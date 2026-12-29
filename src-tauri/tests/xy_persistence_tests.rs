use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, Rgba, RgbaImage};
use nai_studio::{
    db::StudioDb,
    domain::{
        AccountState, ArchivedImage, CharacterPosition, CharacterPrompt, CostEstimate,
        DenoisingFrame, EffortMode, GeneratedArtifact, GenerationRecipe, ModelId, Outfit,
        PreciseRefType, PreciseReference, QueueItem, QueueStatus, StudioSettings, VibeItem, XyAxis,
        XyParameter, XySweepSpec,
    },
    gateway::{FakeNovelAiGateway, GatewayCall},
    metadata::{embed_png_text_chunks, extract_raw_metadata, reverse_import_from_bytes},
    protocol::compile_generation_request,
    queue::StudioEventSink,
    studio::StudioCore,
    vault::MemoryCredentialVault,
};
use serde_json::json;
use std::{
    fs,
    io::Cursor,
    path::Path,
    sync::{Arc, Mutex},
};
use tempfile::TempDir;

const SEED: u64 = 2_345_678_901;
const COLORS: [[u8; 4]; 4] = [
    [255, 0, 0, 255],
    [0, 255, 0, 255],
    [0, 0, 255, 255],
    [255, 0, 255, 255],
];

struct PauseAfter(Mutex<Option<(usize, StudioCore)>>);

impl StudioEventSink for PauseAfter {
    fn emit_account(&self, _: Option<AccountState>) {}
    fn emit_denoising_frame(&self, _: DenoisingFrame) {}
    fn emit_queue(&self, _: Vec<QueueItem>) {}
    fn emit_guardrail(&self, _: CostEstimate) {}
    fn emit_archive_indexed(&self, image: ArchivedImage) {
        let core = {
            let mut state = self.0.lock().unwrap();
            let Some((remaining, _)) = state.as_mut() else {
                return;
            };
            *remaining -= 1;
            if *remaining != 0 {
                return;
            }
            state.take().unwrap().1
        };
        // The sample is visible before record_cell commits its sweep link.
        assert_cell_in_use(&core, &image.id);
        core.pause_queue().unwrap();
    }
}

fn spec() -> XySweepSpec {
    XySweepSpec {
        recipe: GenerationRecipe {
            model: ModelId::V45Full,
            prompt: "柚子, blue sky".into(),
            negative_prompt: "rain".into(),
            seed: Some(SEED),
            ..Default::default()
        },
        x: XyAxis {
            parameter: XyParameter::Scale,
            values: vec!["5".into(), "7".into()],
        },
        y: Some(XyAxis {
            parameter: XyParameter::Steps,
            values: vec!["20".into(), "23".into()],
        }),
    }
}

fn fixture(gateway: &FakeNovelAiGateway, colors: &[[u8; 4]]) {
    let comment = json!({"prompt": "blue sky", "seed": SEED, "steps": 23}).to_string();
    for &color in colors {
        let mut png = Cursor::new(Vec::new());
        RgbaImage::from_pixel(16, 16, Rgba(color))
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let png = embed_png_text_chunks(
            &png.into_inner(),
            &[
                ("Comment", &comment),
                ("Source", ModelId::V45Full.as_str()),
                ("Description", "fake-private-cell-chunk"),
            ],
        )
        .unwrap();
        gateway.push_generation(Ok((vec![], GeneratedArtifact { images: vec![png] })));
    }
}

fn open(path: &Path, archive: &Path) -> (StudioCore, Arc<FakeNovelAiGateway>) {
    let gateway = Arc::new(FakeNovelAiGateway::default());
    gateway.set_subscription(Ok(json!({
        "tier": 3, "active": true,
        "expiresAt": 4_102_444_800_i64,
        "trainingStepsLeft": {"fixedTrainingStepsLeft": 10000, "purchasedTrainingSteps": 2500},
        "usage": {"percent": 100.0, "isNegative": false}
    })));
    let vault = Arc::new(MemoryCredentialVault::default());
    let core = StudioCore::new(StudioDb::open(path).unwrap(), vault, gateway.clone()).unwrap();
    core.save_api_token("pst-fake-xy-persistence-test-token")
        .unwrap();
    core.update_settings(StudioSettings {
        archive_dir: archive.to_str().unwrap().into(),
        request_interval_ms: 0,
        ..Default::default()
    })
    .unwrap();
    (core, gateway)
}

fn pause_after(core: &StudioCore, count: usize) {
    core.clone()
        .with_event_sink(Arc::new(PauseAfter(Mutex::new(Some((
            count,
            core.clone(),
        ))))));
}

fn grid(core: &StudioCore) -> Vec<ArchivedImage> {
    core.list_archived_images(Some("xy-grid".into()), None, None, false, 20, 0)
        .unwrap()
}

fn sweep_count(path: &Path) -> usize {
    rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM xy_sweeps", [], |row| row.get(0))
        .unwrap()
}

fn assert_sent(gateway: &FakeNovelAiGateway, count: usize) {
    assert_eq!(
        gateway
            .calls()
            .iter()
            .filter(|call| matches!(call, GatewayCall::GenerateImage { .. }))
            .count(),
        count
    );
}

fn assert_cell_in_use(core: &StudioCore, id: &str) {
    for delete_file in [false, true] {
        assert!(matches!(
            core.delete_archived_image(id, delete_file),
            Err(nai_studio::StudioError::Validation(message)) if message.contains("正在用于 XY")
        ));
    }
}

#[tokio::test]
async fn xy_grid_survives_mid_sweep_restart_and_fresh_archive_index() {
    let temp = TempDir::new().unwrap();
    let db = temp.path().join("studio.sqlite");
    let archive = temp.path().join("archive");
    fs::create_dir(&archive).unwrap();
    let mut spec = spec();
    spec.recipe.use_coords = true;
    spec.recipe.prompt_group = Some(nai_studio::domain::LibrarySource {
        id: "fake-private-group-id".into(),
        name: "fake-private-group-name".into(),
    });
    spec.recipe.characters = vec![CharacterPrompt {
        prompt: "artist at desk".into(),
        source_card: None,
        outfit: None,
        uc: "standing".into(),
        position: Some(CharacterPosition { x: 0.15, y: 0.85 }),
        enabled: true,
    }];
    let mut portable = spec.recipe.characters.clone();
    let dressed = CharacterPrompt {
        prompt: "silver hair, ".into(),
        uc: "helmet".into(),
        source_card: Some(nai_studio::domain::LibrarySource {
            id: "fake-private-card-id".into(),
            name: "fake-private-card-name".into(),
        }),
        outfit: Some(Outfit {
            name: "fake-private-outfit-name".into(),
            prompt: "blue coat".into(),
            negative_prompt: "red scarf".into(),
        }),
        position: Some(CharacterPosition { x: 0.65, y: 0.55 }),
        enabled: true,
    };
    portable.push(CharacterPrompt {
        prompt: "silver hair, blue coat".into(),
        uc: "helmet, red scarf".into(),
        source_card: None,
        outfit: None,
        ..dressed
    });
    spec.recipe.characters.push(dressed);
    spec.recipe.vibes = vec![VibeItem {
        id: "fake-vibe-id".into(),
        name: "test-only inactive Vibe".into(),
        image_base64: Some("fake-private-original".into()),
        thumbnail: Some("fake-private-thumbnail".into()),
        information_extracted: 1.0,
        strength: 0.6,
        mask: Some("fake-private-mask".into()),
        encodings: vec![],
        enabled: false,
    }];
    let recipe = spec.recipe.clone();
    let first_cell_id;
    {
        let (core, gateway) = open(&db, &archive);
        core.refresh_account_state().await.unwrap();
        fixture(&gateway, &COLORS[..2]);
        pause_after(&core, 2);
        core.enqueue_xy_sweep(spec, None).unwrap();
        core.wait_for_queue_idle().await;
        assert_eq!(
            core.list_queue()
                .unwrap()
                .iter()
                .map(|i| i.status)
                .collect::<Vec<_>>(),
            [
                QueueStatus::Completed,
                QueueStatus::Completed,
                QueueStatus::Paused,
                QueueStatus::Paused,
            ]
        );
        assert!(grid(&core).is_empty());
        assert_sent(&gateway, 2);
        first_cell_id = core.list_queue().unwrap()[0].archived_image_ids[0].clone();
        core.clear_finished_queue().unwrap();
        assert_cell_in_use(&core, &first_cell_id);
        assert_eq!(
            sweep_count(&db),
            1,
            "clearing archived rows must preserve grid progress"
        );
    }
    let (core, gateway) = open(&db, &archive);
    assert_eq!(core.list_queue().unwrap().len(), 2);
    assert_sent(&gateway, 0);
    assert_cell_in_use(&core, &first_cell_id);
    assert_eq!(core.reindex_archive().unwrap(), 0);
    core.refresh_account_state().await.unwrap();
    fixture(&gateway, &COLORS[2..]);
    core.resume_queue(None).unwrap();
    core.wait_for_queue_idle().await;
    assert_sent(&gateway, 2);
    let entries = grid(&core);
    assert_eq!(
        entries.len(),
        1,
        "the remaining two cells should finish the same sweep"
    );
    let image = image::open(&entries[0].path).unwrap().into_rgba8();
    let mut centers = Vec::new();
    for (x, y, pixel) in image.enumerate_pixels() {
        if x > 0
            && y > 0
            && COLORS.contains(&pixel.0)
            && image.get_pixel(x - 1, y) != pixel
            && image.get_pixel(x, y - 1) != pixel
        {
            centers.push(pixel.0);
        }
    }
    assert_eq!(centers, COLORS, "cells must stay in row-major axis order");
    assert_eq!(
        sweep_count(&db),
        0,
        "settled sweeps must release their plan"
    );
    assert!(entries[0].recipe.vibes.is_empty());
    let bytes = fs::read(&entries[0].path).unwrap();
    let fields = extract_raw_metadata(&bytes).unwrap();
    assert_eq!(fields["Description"], "xy-grid");
    assert!(!fields.contains_key("naidata"));
    assert!(fields.values().all(|v| !v.contains("fake-private-")));
    let imported = reverse_import_from_bytes(&bytes, false).unwrap().recipe;
    assert_eq!(imported.prompt, format!("xy-grid, {}", recipe.prompt));
    assert_eq!(imported.negative_prompt, recipe.negative_prompt);
    assert_eq!(
        (imported.width, imported.height),
        (recipe.width, recipe.height)
    );
    assert_eq!(imported.characters, portable);
    assert!(imported.prompt_group.is_none());
    // The local editable recipe keeps the independent snapshot. Portable text
    // must be immediately reusable without duplicating clothing or its UC.
    assert_eq!(entries[0].recipe.characters, recipe.characters);
    assert_eq!(entries[0].recipe.prompt_group, recipe.prompt_group);
    assert_eq!(entries[0].resolved.characters, portable);
    assert!(entries[0].tags.contains(&"blue coat".into()));
    for restored in [&entries[0].recipe, &imported] {
        let compiled = compile_generation_request(restored).unwrap();
        assert_eq!(compiled.resolved.characters, portable);
    }

    let (rebuilt, _) = open(&temp.path().join("rebuilt.sqlite"), &archive);
    assert_eq!(rebuilt.reindex_archive().unwrap(), 5);
    let entries = grid(&rebuilt);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].seed, SEED);
    assert_eq!(entries[0].model, ModelId::V45Full);
    assert!(entries[0].tags.contains(&"xy-grid".into()));
    assert!(entries[0].tags.contains(&"blue coat".into()));
    assert_eq!(entries[0].recipe.characters, portable);
    assert!(entries[0].recipe.prompt_group.is_none());
    assert_eq!(entries[0].resolved.characters, portable);
    core.delete_archived_image(&first_cell_id, false).unwrap();
    assert_eq!(core.reindex_archive().unwrap(), 1);
}

async fn check_medium_grid(reference_enabled: bool) {
    let temp = TempDir::new().unwrap();
    let archive = temp.path().join("archive");
    fs::create_dir(&archive).unwrap();
    let (core, gateway) = open(&temp.path().join("studio.sqlite"), &archive);
    core.refresh_account_state().await.unwrap();
    fixture(&gateway, &COLORS[..1]);
    let mut spec = spec();
    spec.x.values = vec![spec.recipe.scale.to_string()];
    spec.y = None;
    spec.recipe.model = if reference_enabled {
        ModelId::V5FullMedium
    } else {
        ModelId::V5Full
    };
    spec.recipe.effort = EffortMode::Medium;
    spec.recipe.steps = 14;
    let mut png = Cursor::new(Vec::new());
    RgbaImage::new(64, 64)
        .write_to(&mut png, ImageFormat::Png)
        .unwrap();
    let private_image = STANDARD.encode(png.into_inner());
    spec.recipe.precise_references.push(PreciseReference {
        image_base64: private_image.clone(),
        kind: PreciseRefType::Character,
        strength: 1.0,
        fidelity: 1.0,
        prefer_same_outfit: false,
        enabled: reference_enabled,
    });
    let quote = core.estimate_xy_cost(&spec).unwrap();
    assert_eq!(quote.total_anlas, if reference_enabled { 5 } else { 0 });
    let queued = core
        .enqueue_xy_sweep(spec.clone(), quote.allow_paid_spend_token)
        .unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(queued[0].recipe, spec.recipe);
    assert_sent(&gateway, 1);
    let request = gateway
        .calls()
        .into_iter()
        .find_map(|call| match call {
            GatewayCall::GenerateImage { request, .. } => Some(request),
            _ => None,
        })
        .unwrap();
    let (model, steps) = if reference_enabled {
        (ModelId::V5Full, 28)
    } else {
        (ModelId::V5FullMedium, 14)
    };
    assert_eq!(request["model"], model.as_str());
    assert_eq!(request["parameters"]["steps"], steps);
    let sheet = grid(&core).pop().unwrap();
    let png = fs::read(&sheet.path).unwrap();
    let fields = extract_raw_metadata(&png).unwrap();
    assert!(fields
        .values()
        .all(|v| !v.contains(&private_image) && !v.contains("director_reference")));
    let imported = reverse_import_from_bytes(&png, true).unwrap().recipe;
    for recipe in [sheet.recipe, imported] {
        assert!(recipe.precise_references.is_empty());
        let restored = compile_generation_request(&recipe).unwrap();
        assert_eq!(restored.effective_model, model);
        assert_eq!(restored.request["parameters"]["steps"], steps);
    }
    assert_eq!(sheet.model, model);
}

#[tokio::test]
async fn xy_reimport_keeps_medium_when_selected_as_effort() {
    check_medium_grid(false).await;
}

#[tokio::test]
async fn xy_reimport_keeps_promoted_high_without_its_private_reference() {
    check_medium_grid(true).await;
}

#[tokio::test]
async fn xy_validates_the_cells_after_applying_the_steps_axis() {
    let temp = TempDir::new().unwrap();
    let (core, gateway) = open(&temp.path().join("studio.sqlite"), temp.path());
    core.refresh_account_state().await.unwrap();
    core.pause_queue().unwrap();
    let mut spec = spec();
    spec.recipe.steps = 0;
    assert!(compile_generation_request(&spec.recipe).is_err());
    let items = core.enqueue_xy_sweep(spec, None).unwrap();
    assert_eq!(
        items
            .iter()
            .map(|item| item.recipe.steps)
            .collect::<Vec<_>>(),
        [20, 20, 23, 23]
    );
    assert_sent(&gateway, 0);
}

#[tokio::test]
async fn failed_grid_retries_locally_without_credentials_or_rebilling() {
    let temp = TempDir::new().unwrap();
    let db = temp.path().join("studio.sqlite");
    let archive = temp.path().join("archive");
    let moved = temp.path().join("moved.png");
    fs::create_dir(&archive).unwrap();
    let finalizer_id;
    {
        let (core, gateway) = open(&db, &archive);
        core.refresh_account_state().await.unwrap();
        fixture(&gateway, &COLORS);
        pause_after(&core, 1);
        core.enqueue_xy_sweep(spec(), None).unwrap();
        core.wait_for_queue_idle().await;
        let path = core
            .list_archived_images(None, None, None, false, 10, 0)
            .unwrap()
            .remove(0)
            .path;
        fs::rename(&path, &moved).unwrap();

        core.resume_queue(None).unwrap();
        core.wait_for_queue_idle().await;
        let queue = core.list_queue().unwrap();
        assert!(queue[..3]
            .iter()
            .all(|item| item.status == QueueStatus::Completed));
        let finalizer = queue.last().unwrap();
        assert_eq!(finalizer.status, QueueStatus::Failed);
        assert!(finalizer
            .error
            .as_ref()
            .unwrap()
            .contains("重试只在本地合成"));
        assert!(queue.iter().all(|item| item.archived_image_ids.len() == 1));
        assert!(grid(&core).is_empty());
        assert_eq!(sweep_count(&db), 1);
        assert_sent(&gateway, 4);
        // Restore the original (same path and digest), rather than regenerating.
        fs::rename(&moved, path).unwrap();
        finalizer_id = finalizer.id.clone();
    }
    // Simulate a crash after the final cell's progress was committed, before
    // the local grid job could settle. Even a paid cell must not POST again.
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute(
            "UPDATE queue_items SET status='Running', item_json=json_set(item_json,
         '$.status','Running','$.estimatedAnlas',100) WHERE id=?1",
            [&finalizer_id],
        )
        .unwrap();
    let (core, gateway) = open(&db, &archive);
    assert_eq!(
        core.list_queue().unwrap().last().unwrap().status,
        QueueStatus::Failed
    );
    core.clear_api_token().unwrap();
    core.pause_queue().unwrap();
    core.retry_queue_item(&finalizer_id, None).unwrap();
    assert_eq!(
        core.list_queue().unwrap().last().unwrap().status,
        QueueStatus::Paused
    );
    core.resume_queue(None).unwrap();
    core.wait_for_queue_idle().await;
    assert!(gateway.calls().is_empty(), "a grid retry is strictly local");
    assert_eq!(grid(&core).len(), 1);
    assert_eq!(sweep_count(&db), 0);
    assert!(core
        .list_queue()
        .unwrap()
        .iter()
        .all(|item| item.status == QueueStatus::Completed));
    assert_eq!(fs::read_dir(archive).unwrap().count(), 5);
}

#[tokio::test]
async fn removing_or_clearing_unarchived_cells_releases_plans_without_deleting_pngs() {
    let temp = TempDir::new().unwrap();
    let db = temp.path().join("studio.sqlite");
    let archive = temp.path().join("archive");
    fs::create_dir(&archive).unwrap();
    let (core, gateway) = open(&db, &archive);
    core.refresh_account_state().await.unwrap();
    fixture(&gateway, &COLORS[..1]);
    pause_after(&core, 1);
    let first = core.enqueue_xy_sweep(spec(), None).unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(sweep_count(&db), 1);
    let first_cell_id = core.list_queue().unwrap()[0].archived_image_ids[0].clone();
    assert_cell_in_use(&core, &first_cell_id);
    core.remove_queue_item(&first[1].id).unwrap();
    assert_eq!(sweep_count(&db), 0);
    core.delete_archived_image(&first_cell_id, false).unwrap();
    assert_eq!(core.reindex_archive().unwrap(), 1);

    let second = core.enqueue_xy_sweep(spec(), None).unwrap();
    assert_eq!(sweep_count(&db), 1);
    core.cancel_queue_item(&second[0].id).unwrap();
    core.clear_finished_queue().unwrap();
    assert_eq!(sweep_count(&db), 0);
    assert_eq!(fs::read_dir(archive).unwrap().count(), 1);
    assert_sent(&gateway, 1);
}

#[tokio::test]
async fn partial_grid_preserves_cells_and_finishes_after_only_the_missing_cell_is_retried() {
    let temp = TempDir::new().unwrap();
    let db = temp.path().join("studio.sqlite");
    let archive = temp.path().join("archive");
    fs::create_dir(&archive).unwrap();
    let (core, gateway) = open(&db, &archive);
    core.refresh_account_state().await.unwrap();
    fixture(&gateway, &COLORS[..1]);
    gateway.push_generation(Err(nai_studio::StudioError::HttpStatus(422)));
    fixture(&gateway, &COLORS[2..]);
    let batch = core.enqueue_xy_sweep(spec(), None).unwrap();
    core.wait_for_queue_idle().await;

    let partial = core.list_queue().unwrap();
    assert_eq!(partial[1].status, QueueStatus::Failed);
    assert!(partial[1].error.is_some());
    assert_eq!(
        partial
            .iter()
            .map(|i| i.archived_image_ids.len())
            .sum::<usize>(),
        3
    );
    assert!(grid(&core).is_empty());
    assert_eq!(sweep_count(&db), 1);
    assert_eq!(fs::read_dir(&archive).unwrap().count(), 3);

    fixture(&gateway, &COLORS[1..2]);
    core.retry_queue_item(&batch[1].id, None).unwrap();
    core.wait_for_queue_idle().await;
    assert_sent(&gateway, 5);
    assert_eq!(grid(&core).len(), 1);
    assert_eq!(sweep_count(&db), 0);
    assert_eq!(fs::read_dir(archive).unwrap().count(), 5);
}

async fn resume_grid_at_publish_boundary(stop_sql: &str, indexed: bool, scan: bool) {
    let temp = TempDir::new().unwrap();
    let db = temp.path().join("studio.sqlite");
    let archive = temp.path().join("archive");
    let new_archive = temp.path().join("new-archive");
    fs::create_dir(&archive).unwrap();
    fs::create_dir(&new_archive).unwrap();
    let (finalizer_id, expected_id, path, bytes) = {
        let (core, gateway) = open(&db, &archive);
        let sql = rusqlite::Connection::open(&db).unwrap();
        sql.execute_batch(stop_sql).unwrap();
        core.refresh_account_state().await.unwrap();
        fixture(&gateway, &COLORS);
        let queued = core.enqueue_xy_sweep(spec(), None).unwrap();
        core.wait_for_queue_idle().await;
        assert_sent(&gateway, 4);
        let queue = core.list_queue().unwrap();
        let finalizer = queue.last().unwrap();
        assert_eq!(finalizer.status, QueueStatus::Failed);
        let expected_id = format!("xy-grid-{}", queued[0].sweep_id.as_deref().unwrap());
        let configured = fs::canonicalize(&archive).unwrap();
        let path = configured.join(format!("NAI_{expected_id}.png"));
        let bytes = fs::read(&path).unwrap();
        assert_eq!(grid(&core).len(), usize::from(indexed));
        assert_eq!(fs::read_dir(&archive).unwrap().count(), 5);
        // The recovery must not rerender anything, even if a cell is offline.
        let first = core
            .list_archived_images(None, None, None, false, 10, 0)
            .unwrap()
            .into_iter()
            .find(|image| image.id == queue[0].archived_image_ids[0])
            .unwrap();
        fs::rename(first.path, temp.path().join("cell-outside-archive.png")).unwrap();
        sql.execute_batch("DROP TRIGGER xy_stop").unwrap();
        sql.execute(
            "UPDATE queue_items SET status='Running', item_json=json_set(item_json,
             '$.status','Running','$.estimatedAnlas',100) WHERE id=?1",
            [&finalizer.id],
        )
        .unwrap();
        if scan {
            // A user could scan after publish but before the original index
            // insert: the verified path must not be duplicated.
            assert_eq!(core.reindex_archive().unwrap(), 1);
        }
        (finalizer.id.clone(), expected_id, path, bytes)
    };

    let (core, gateway) = open(&db, &new_archive);
    assert_eq!(
        core.list_queue().unwrap().last().unwrap().status,
        QueueStatus::Failed
    );
    core.clear_api_token().unwrap();
    if !indexed && !scan {
        let conflicting_bytes = b"fixture: foreign file at the reserved path";
        fs::write(&path, conflicting_bytes).unwrap();
        core.retry_queue_item(&finalizer_id, None).unwrap();
        core.resume_queue(None).unwrap();
        core.wait_for_queue_idle().await;
        assert_eq!(
            core.list_queue().unwrap().last().unwrap().status,
            QueueStatus::Failed
        );
        assert_eq!(fs::read(&path).unwrap(), conflicting_bytes);
        assert!(gateway.calls().is_empty());
        fs::write(&path, &bytes).unwrap();
    }
    core.retry_queue_item(&finalizer_id, None).unwrap();
    core.resume_queue(None).unwrap();
    core.wait_for_queue_idle().await;
    assert!(
        gateway.calls().is_empty(),
        "retry must never call the gateway"
    );
    assert!(core
        .list_queue()
        .unwrap()
        .iter()
        .all(|i| i.status == QueueStatus::Completed));
    assert_eq!(sweep_count(&db), 0);
    assert_eq!(fs::read_dir(&new_archive).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&archive).unwrap().count(), 4);
    assert_eq!(fs::read(&path).unwrap(), bytes);
    core.update_settings(StudioSettings {
        archive_dir: archive.to_str().unwrap().into(),
        ..Default::default()
    })
    .unwrap();
    let images = grid(&core);
    assert_eq!(images.len(), 1);
    assert_eq!(Path::new(&images[0].path), path);
    if !scan {
        assert_eq!(images[0].id, expected_id);
    }
}

const STOP_BEFORE_INDEX: &str = "CREATE TRIGGER xy_stop BEFORE INSERT ON archived_images
    WHEN NEW.id LIKE 'xy-grid-%' BEGIN SELECT RAISE(ABORT, 'before index'); END;";

#[tokio::test]
async fn xy_restart_reuses_published_grid_before_index_insert() {
    resume_grid_at_publish_boundary(STOP_BEFORE_INDEX, false, false).await;
}

#[tokio::test]
async fn xy_restart_reuses_published_grid_indexed_by_directory_scan() {
    resume_grid_at_publish_boundary(STOP_BEFORE_INDEX, false, true).await;
}

#[tokio::test]
async fn xy_restart_reuses_indexed_grid_before_progress_commit() {
    resume_grid_at_publish_boundary(
        "CREATE TRIGGER xy_stop BEFORE UPDATE OF sweep_json ON xy_sweeps
         WHEN json_extract(NEW.sweep_json, '$.grid_archive_id') IS NOT NULL
         BEGIN SELECT RAISE(ABORT, 'before progress'); END;",
        true,
        false,
    )
    .await;
}

#[tokio::test]
async fn xy_identical_sweeps_keep_distinct_outputs() {
    let temp = TempDir::new().unwrap();
    let db = temp.path().join("studio.sqlite");
    let archive = temp.path().join("archive");
    fs::create_dir(&archive).unwrap();
    let (core, gateway) = open(&db, &archive);
    core.refresh_account_state().await.unwrap();
    fixture(&gateway, &[COLORS[0], COLORS[0]]);
    let mut spec = spec();
    spec.x.values.truncate(1);
    spec.y = None;
    let first = core.enqueue_xy_sweep(spec.clone(), None).unwrap();
    let second = core.enqueue_xy_sweep(spec, None).unwrap();
    core.wait_for_queue_idle().await;
    let images = grid(&core);
    assert_eq!(images.len(), 2);
    assert_eq!(
        fs::read(&images[0].path).unwrap(),
        fs::read(&images[1].path).unwrap()
    );
    for sweep in [first, second] {
        let expected = format!("xy-grid-{}", sweep[0].sweep_id.as_deref().unwrap());
        assert!(images.iter().any(|image| image.id == expected));
    }
    assert_sent(&gateway, 2);
}
