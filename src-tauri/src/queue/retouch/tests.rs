//! The fake gateway, temporary database, memory vault and generated fixtures
//! here exercise the exact worker used by desktop commands.
use super::*;
use crate::{
    archive::archive_generated_png,
    domain::{
        AccountState, ArchivedImage, GeneratedArtifact, Img2Img, QueueStatus, StudioSettings,
    },
    gateway::{FakeNovelAiGateway, GatewayCall, NovelAiGateway},
    queue::RecordingEventSink,
    retouch::{RetouchTool, Selection},
    retouch_tools::{RetouchRequest, RetouchResponse},
    vault::MemoryCredentialVault,
};
use image::{ImageFormat, Rgba, RgbaImage};
use std::{fs, io::Cursor, path::Path, sync::Arc, time::Duration};
use tempfile::TempDir;
use tokio::sync::Notify;

const FIXTURE: &str = "pst-fixture-alpha";
const REPLACEMENT: &str = "pst-fixture-beta";

fn studio(dir: &Path, gateway: Arc<dyn NovelAiGateway>) -> StudioCore {
    let core = StudioCore::new(
        StudioDb::open(dir.join("studio.sqlite")).unwrap(),
        Arc::new(MemoryCredentialVault::default()),
        gateway,
    )
    .unwrap()
    .with_default_archive_dir(dir.join("archive"))
    .with_retry_base_backoff(Duration::ZERO);
    core.update_settings(StudioSettings {
        request_interval_ms: 0,
        ..core.settings()
    })
    .unwrap();
    core
}

fn png(red: u8) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    RgbaImage::from_fn(64, 64, |x, y| {
        Rgba([
            red,
            x as u8,
            y as u8,
            if x == 0 {
                0
            } else if y == 30 {
                119
            } else {
                255
            },
        ])
    })
    .write_to(&mut out, ImageFormat::Png)
    .unwrap();
    out.into_inner()
}

fn source(core: &StudioCore) -> ArchivedImage {
    source_with_model(core, ModelId::V5Full)
}

fn source_with_model(core: &StudioCore, model: ModelId) -> ArchivedImage {
    archive_generated_png(
        core.db(),
        &core.writable_archive_dir().unwrap(),
        &png(18),
        &GenerationRecipe {
            prompt: "||cat|dog||".into(),
            img2img: Some(Img2Img {
                image_base64: "private-test-input".into(),
                strength: 0.4,
                noise: 0.0,
            }),
            snippet_ids: vec!["private-snippet".into()],
            width: 64,
            height: 64,
            model,
            effort: EffortMode::High,
            ..Default::default()
        },
        &ResolvedPrompt {
            prompt: "cat, star hairpin".into(),
            negative_prompt: "blur".into(),
            seed: 77,
            ..Default::default()
        },
        None,
    )
    .unwrap()
}

fn draft(id: &str) -> RetouchDraft {
    RetouchDraft {
        request_id: Uuid::new_v4().to_string(),
        source_id: id.into(),
        tool: RetouchTool::Inpaint,
        prompt: "cat, silver hairpin".into(),
        negative_prompt: "blur".into(),
        strength: 0.6,
        count: 1,
        emotion: "happy".into(),
        defry: 2,
        scale: 4,
        sketch: false,
        selection: Some(Selection {
            width: 64,
            height: 64,
            paint: (16..48).map(|row| [64 * row + 16, 32]).collect(),
            protect: (16..48).map(|row| [64 * row + 31, 1]).collect(),
        }),
        blend: false,
        seed: Some(88),
    }
}

fn response(roles: &[&str]) -> RetouchResponse {
    RetouchResponse {
        artifact: GeneratedArtifact {
            images: (0..roles.len()).map(|i| png(120 + i as u8)).collect(),
        },
        roles: roles.iter().map(|role| role.to_string()).collect(),
        interrupted: false,
    }
}

fn calls(gateway: &FakeNovelAiGateway) -> usize {
    gateway
        .calls()
        .iter()
        .filter(|call| matches!(call, GatewayCall::RetouchImage { .. }))
        .count()
}

fn assert_protected(png_bytes: &[u8]) {
    let before = image::load_from_memory(&png(18)).unwrap().into_rgba8();
    let after = image::load_from_memory(png_bytes).unwrap().into_rgba8();
    assert_eq!(before.dimensions(), after.dimensions());
    for (x, y, color) in before.enumerate_pixels() {
        if x == 31 || !(16..48).contains(&x) || !(16..48).contains(&y) {
            assert_eq!(after.get_pixel(x, y), color, "pixel {x},{y}");
        }
    }
    assert_eq!(after.get_pixel(24, 24)[0], 120);
}

fn confirmed(core: &StudioCore, edit: &RetouchDraft) -> QueueItem {
    let quote = core.estimate_retouch_cost(edit).unwrap();
    assert!(quote.total_anlas > 0);
    core.enqueue_retouch(edit.clone(), quote.allow_paid_spend_token)
        .unwrap()
}

#[tokio::test]
async fn exact_consent_and_concurrent_replay_survive_restart_and_queue_cleanup() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let sink = Arc::new(RecordingEventSink::default());
    let core = studio(temp.path(), fake.clone()).with_event_sink(sink.clone());
    core.save_api_token(FIXTURE).unwrap();
    let original = source(&core);
    let edit = draft(&original.id);
    let quote = core.estimate_retouch_cost(&edit).unwrap();
    let changed = RetouchDraft {
        blend: true,
        ..edit.clone()
    };
    assert!(matches!(
        core.enqueue_retouch(edit.clone(), None),
        Err(StudioError::GuardrailConfirmationRequired(_))
    ));
    assert!(matches!(
        core.enqueue_retouch(changed.clone(), quote.allow_paid_spend_token.clone()),
        Err(StudioError::GuardrailConfirmationRequired(_))
    ));
    core.save_api_token(REPLACEMENT).unwrap();
    assert!(matches!(
        core.enqueue_retouch(edit.clone(), quote.allow_paid_spend_token),
        Err(StudioError::GuardrailConfirmationRequired(_))
    ));
    assert_eq!(sink.guardrails().len(), 3);
    assert!(core.list_queue().unwrap().is_empty());
    assert!(fake.calls().is_empty());

    fake.set_retouch(Ok(response(&["局部重绘"])));
    let quote = core.estimate_retouch_cost(&edit).unwrap();
    let first = std::thread::scope(|scope| {
        let submit = || {
            core.enqueue_retouch(edit.clone(), quote.allow_paid_spend_token.clone())
                .unwrap()
        };
        let task = scope.spawn(submit);
        let item = submit();
        assert_eq!(task.join().unwrap().id, item.id);
        item
    });
    core.wait_for_queue_idle().await;
    assert_eq!(calls(&fake), 1);
    assert_eq!(core.list_queue().unwrap().len(), 1);
    let replay = core.enqueue_retouch(edit.clone(), None).unwrap();
    assert_eq!(replay.id, first.id);
    assert_eq!(replay.status, QueueStatus::Completed, "{:?}", replay.error);
    assert!(replay.recipe.img2img.is_none());
    assert!(replay.recipe.snippet_ids.is_empty());
    assert!(sink.archived_images().is_empty());
    assert!(sink.denoising_frames().is_empty());
    assert_eq!(
        sink.queue_updates().last().unwrap()[0].status,
        QueueStatus::Completed
    );
    assert_eq!(read_indexed_png(core.db(), &original.id).unwrap(), png(18));
    let version = core
        .retouch_version(&replay.archived_image_ids[0])
        .unwrap()
        .unwrap();
    assert_eq!(version.source_id, original.id);
    assert_eq!(version.root_id, original.id);
    assert_eq!(version.group_id, first.id);
    assert_eq!(version.role, "局部重绘");
    assert_eq!(version.draft, edit);
    assert!(!version.in_gallery);
    assert_protected(&read_indexed_png(core.db(), &version.image.id).unwrap());
    assert_eq!(
        core.archive_summaries(None, None, None, false, 100, 0)
            .unwrap()
            .len(),
        1
    );
    core.clear_finished_queue().unwrap();
    drop(core);
    let core = studio(temp.path(), fake.clone());
    assert!(matches!(
        core.enqueue_retouch(edit, None),
        Err(StudioError::MaybeProcessed(_))
    ));
    assert!(matches!(
        core.enqueue_retouch(changed, None),
        Err(StudioError::Validation(_))
    ));
    assert!(core.list_queue().unwrap().is_empty());
    assert_eq!(core.retouch_history(None, 100, 0).unwrap().len(), 1);
    assert_eq!(calls(&fake), 1);
}

#[tokio::test]
async fn focused_retouch_shows_the_approved_working_size_then_archives_original_dimensions() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    core.save_api_token(FIXTURE).unwrap();
    core.pause_queue().unwrap();
    let original = source_with_model(&core, ModelId::V5Curated);
    let edit = RetouchDraft {
        tool: RetouchTool::Focus,
        strength: 0.39999999999999997,
        ..draft(&original.id)
    };
    let quote = core.estimate_retouch_cost(&edit).unwrap();
    assert!(quote.line_items[0].label.contains("1024×1024"));
    assert!(quote.line_items[0].label.contains("V4.5 Curated"));
    let paused = confirmed(&core, &edit);
    assert_eq!(paused.status, QueueStatus::Paused);
    assert_eq!(paused.recipe.model, ModelId::V45Curated);
    assert_eq!((paused.recipe.width, paused.recipe.height), (1024, 1024));
    assert_eq!(paused.recipe.seed, edit.seed);
    assert_eq!(paused.recipe.prompt, edit.prompt);
    assert!(paused.recipe.img2img.is_none());
    assert!(fake.calls().is_empty());
    let mut reply = response(&["聚焦"]);
    let mut out = Cursor::new(Vec::new());
    RgbaImage::from_pixel(1024, 1024, Rgba([120, 10, 30, 255]))
        .write_to(&mut out, ImageFormat::Png)
        .unwrap();
    reply.artifact.images[0] = out.into_inner();
    fake.set_retouch(Ok(reply));
    core.resume_queue(quote.allow_paid_spend_token).unwrap();
    core.wait_for_queue_idle().await;
    let row = &core.list_queue().unwrap()[0];
    assert_eq!(row.status, QueueStatus::Completed, "{:?}", row.error);
    assert_eq!(paused.recipe, row.recipe);
    let version = core
        .retouch_version(&row.archived_image_ids[0])
        .unwrap()
        .unwrap();
    assert_eq!(version.image.model, ModelId::V45Curated);
    assert_eq!(version.draft, edit);
    assert_eq!((version.image.width, version.image.height), (64, 64));
    assert_protected(&read_indexed_png(core.db(), &version.image.id).unwrap());
    assert_eq!(calls(&fake), 1);
}

#[tokio::test]
async fn mixed_resume_requires_the_combined_price_and_only_ordinary_images_emit_archive_events() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let sink = Arc::new(RecordingEventSink::default());
    let core = studio(temp.path(), fake.clone()).with_event_sink(sink.clone());
    core.save_api_token(FIXTURE).unwrap();
    let original = source(&core);
    core.pause_queue().unwrap();
    let ordinary = GenerationRecipe::default();
    let ordinary_quote = core.estimate_cost(&ordinary).unwrap();
    core.enqueue_generation(ordinary, 1, ordinary_quote.allow_paid_spend_token.clone())
        .unwrap();
    let edit = RetouchDraft {
        tool: RetouchTool::Variation,
        selection: None,
        count: 2,
        ..draft(&original.id)
    };
    let item = confirmed(&core, &edit);
    let combined = match core.resume_queue(ordinary_quote.allow_paid_spend_token) {
        Err(StudioError::GuardrailConfirmationRequired(cost)) => cost,
        other => panic!("expected a combined guardrail, got {other:?}"),
    };
    assert_eq!(
        combined.total_anlas,
        ordinary_quote.total_anlas + item.estimated_anlas
    );
    assert!(core
        .list_queue()
        .unwrap()
        .iter()
        .all(|i| i.status == QueueStatus::Paused));
    assert_eq!(calls(&fake), 0);
    fake.set_generation(Ok((
        vec![],
        GeneratedArtifact {
            images: vec![png(3)],
        },
    )));
    fake.set_retouch(Ok(response(&["相似变体甲", "相似变体乙"])));
    core.resume_queue(combined.allow_paid_spend_token).unwrap();
    core.wait_for_queue_idle().await;
    let queue = core.list_queue().unwrap();
    assert!(
        queue.iter().all(|i| i.status == QueueStatus::Completed),
        "{queue:?}"
    );
    let posts: Vec<_> = fake
        .calls()
        .into_iter()
        .filter_map(|call| match call {
            GatewayCall::RetouchImage { .. } => Some("retouch"),
            GatewayCall::GenerateImage { .. } => Some("generate"),
            _ => None,
        })
        .collect();
    assert_eq!(posts, ["generate", "retouch"]);
    assert_eq!(sink.archived_images().len(), 1);
    assert_eq!(sink.archived_images()[0].id, queue[0].archived_image_ids[0]);
    let group = core.retouch_history(Some(&original.id), 20, 0).unwrap();
    assert_eq!(group.len(), 2);
    assert_eq!(group[0].role, "相似变体甲");
    assert_eq!(group[1].role, "相似变体乙");
    assert!(group.iter().all(|v| v.group_id == item.id && !v.in_gallery));
    fake.set_retouch(Ok(response(&["微调分支"])));
    confirmed(&core, &draft(&group[1].image.id));
    core.wait_for_queue_idle().await;
    let history = core.retouch_history(Some(&original.id), 20, 0).unwrap();
    assert_eq!(history.len(), 3);
    assert_eq!(history[0].source_id, group[1].image.id);
    assert_eq!(history[0].root_id, original.id);
    assert_eq!(calls(&fake), 2);
}

#[tokio::test]
async fn ambiguous_and_empty_retouched_responses_cannot_be_retried_or_resumed() {
    for reply in [
        Err(StudioError::HttpStatus(502)),
        Err(StudioError::HttpStatus(408)),
        Err(StudioError::Network),
        Err(StudioError::Protocol("malformed".into())),
        Err(StudioError::MaybeProcessed("dropped".into())),
        Ok(response(&[])),
    ] {
        let temp = TempDir::new().unwrap();
        let fake = Arc::new(FakeNovelAiGateway::default());
        let core = studio(temp.path(), fake.clone());
        core.save_api_token(FIXTURE).unwrap();
        fake.set_retouch(reply);
        let edit = draft(&source(&core).id);
        let item = confirmed(&core, &edit);
        core.wait_for_queue_idle().await;
        assert_eq!(calls(&fake), 1);
        assert_eq!(
            core.list_queue().unwrap()[0].status,
            QueueStatus::MaybeProcessed
        );
        assert!(!core.queue_item_has_staged_images(&item.id).unwrap());
        drop(core);

        let core = studio(temp.path(), fake.clone());
        core.save_api_token(FIXTURE).unwrap();
        let token = core
            .estimate_retouch_cost(&edit)
            .unwrap()
            .allow_paid_spend_token;
        assert!(matches!(
            core.retry_queue_item(&item.id, token.clone()),
            Err(StudioError::MaybeProcessed(_))
        ));
        core.resume_queue(None).unwrap();
        let replayed = core.enqueue_retouch(edit, token).unwrap();
        assert_eq!(replayed.status, QueueStatus::MaybeProcessed);
        core.wait_for_queue_idle().await;
        assert_eq!(calls(&fake), 1);
        assert!(core.retouch_history(None, 10, 0).unwrap().is_empty());
    }
}

#[tokio::test]
async fn failed_indexing_can_recompose_even_after_deleting_the_original_and_restarting() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    core.save_api_token(FIXTURE).unwrap();
    let original = source(&core);
    let edit = draft(&original.id);
    core.db()
        .connection()
        .execute_batch(
            "CREATE TRIGGER block_index BEFORE INSERT ON retouch_history
         BEGIN SELECT RAISE(ABORT, 'offline test'); END;",
        )
        .unwrap();
    fake.set_retouch(Ok(response(&["成图"])));
    let item = confirmed(&core, &edit);
    core.wait_for_queue_idle().await;
    assert_eq!(calls(&fake), 1);
    assert!(core.queue_item_has_staged_images(&item.id).unwrap());
    assert_eq!(
        core.list_queue().unwrap()[0].status,
        QueueStatus::MaybeProcessed
    );
    assert!(core.remove_queue_item(&item.id).is_err());
    let (archive_id, staged, preserved): (String, Vec<u8>, Vec<u8>) = core.db().connection().query_row(
        "SELECT s.archive_id,s.png,q.source_png FROM queue_archive_samples s JOIN queue_retouch q USING(item_id)",
        [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).unwrap();
    assert_eq!(staged, png(120));
    assert_eq!(preserved, png(18));
    core.db()
        .connection()
        .execute_batch("DROP TRIGGER block_index")
        .unwrap();
    core.delete_archived_image(&original.id, true).unwrap();
    assert!(!Path::new(&original.path).exists());
    drop(core);

    let calls_before_recovery = fake.calls().len();
    let core = studio(temp.path(), fake.clone());
    core.pause_queue().unwrap();
    core.retry_queue_item(&item.id, None).unwrap();
    core.wait_for_queue_idle().await;
    let saved = &core.list_queue().unwrap()[0];
    assert_eq!(saved.status, QueueStatus::Completed, "{:?}", saved.error);
    assert_eq!(saved.archived_image_ids, [archive_id.as_str()]);
    let history = core.retouch_history(None, 100, 0).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0].source_id, original.id);
    assert_eq!(history[0].role, "成图");
    assert_protected(&read_indexed_png(core.db(), &archive_id).unwrap());
    assert_eq!(fake.calls().len(), calls_before_recovery);
    assert!(!core.queue_item_has_staged_images(&item.id).unwrap());
    let temporary_data: bool = core.db().connection().query_row(
        "SELECT EXISTS(SELECT 1 FROM queue_retouch UNION ALL SELECT 1 FROM queue_archive_samples)", [], |r| r.get(0),
    ).unwrap();
    assert!(!temporary_data);
}

#[tokio::test]
async fn recovering_a_partial_group_keeps_promoted_siblings_and_returned_seeds() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    core.save_api_token(FIXTURE).unwrap();
    let original = source(&core);
    let edit = RetouchDraft {
        tool: RetouchTool::Variation,
        selection: None,
        count: 3,
        ..draft(&original.id)
    };
    let mut reply = response(&["先到", "中间", "最后"]);
    for (bytes, comment) in reply.artifact.images.iter_mut().zip([
        r#"{"seed":0,"prompt":"untrusted","model_name":"untrusted"}"#,
        r#"{"seed":109}"#,
        r#"{"seed":10000000000}"#,
    ]) {
        *bytes = crate::metadata::embed_png_text_chunks(bytes, &[("Comment", comment)]).unwrap();
    }
    fake.set_retouch(Ok(reply));
    core.db()
        .connection()
        .execute_batch(
            "CREATE TRIGGER block_middle BEFORE INSERT ON retouch_history
             WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT, 'offline test'); END;",
        )
        .unwrap();
    let item = confirmed(&core, &edit);
    core.wait_for_queue_idle().await;
    let pending = &core.list_queue().unwrap()[0];
    assert_eq!(pending.status, QueueStatus::MaybeProcessed);
    assert_eq!(pending.archived_image_ids.len(), 2);
    let first = &pending.archived_image_ids[0];
    let last = &pending.archived_image_ids[1];
    core.set_retouch_gallery(std::slice::from_ref(first), true)
        .unwrap();
    core.clear_finished_queue().unwrap();
    assert!(core.queue_item_has_staged_images(&item.id).unwrap());
    core.db()
        .connection()
        .execute_batch("DROP TRIGGER block_middle")
        .unwrap();
    drop(core);

    let before_recovery = fake.calls().len();
    let core = studio(temp.path(), fake.clone());
    core.retry_queue_item(&item.id, None).unwrap();
    core.wait_for_queue_idle().await;
    let saved = &core.list_queue().unwrap()[0];
    assert_eq!(saved.status, QueueStatus::Completed, "{:?}", saved.error);
    assert_eq!(saved.archived_image_ids.len(), 3);
    let group = core.retouch_history(Some(&original.id), 10, 0).unwrap();
    assert_eq!(group.len(), 3);
    assert_eq!(&group[0].image.id, first);
    assert_eq!(&group[2].image.id, last);
    for (i, version) in group.iter().enumerate() {
        assert_eq!(version.image.id, saved.archived_image_ids[i]);
        assert_eq!(version.ordinal, i as u32);
        assert_eq!(version.group_id, item.id);
        assert_eq!(version.in_gallery, i == 0);
        assert_eq!(version.image.resolved.seed, [0, 109, 88][i]);
        assert_eq!(version.image.resolved.prompt, edit.prompt);
        assert_eq!(version.image.model, ModelId::V5Full);
    }
    assert_eq!(calls(&fake), 1);
    assert_eq!(fake.calls().len(), before_recovery);
    assert_eq!(
        core.archive_summaries(None, None, None, false, 10, 0)
            .unwrap()
            .len(),
        2
    );
}

#[tokio::test]
async fn emergency_journal_keeps_roles_and_detects_damage_without_a_second_post() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    core.save_api_token(FIXTURE).unwrap();
    let edit = RetouchDraft {
        tool: RetouchTool::Variation,
        selection: None,
        count: 3,
        ..draft(&source(&core).id)
    };
    core.db()
        .connection()
        .execute_batch(
            "CREATE TRIGGER block_staging BEFORE INSERT ON queue_archive_samples
         BEGIN SELECT RAISE(ABORT, 'offline test'); END;",
        )
        .unwrap();
    fake.set_retouch(Ok(RetouchResponse {
        interrupted: true,
        ..response(&["主体", "草稿"])
    }));
    let item = confirmed(&core, &edit);
    core.wait_for_queue_idle().await;
    let file = core
        .db()
        .archive_recovery_dir()
        .unwrap()
        .join(format!("{}.stage", item.id));
    let journal = fs::read(&file).unwrap();
    let mut damaged = journal.clone();
    damaged[18] ^= 1;
    fs::write(&file, &damaged).unwrap();
    core.db()
        .connection()
        .execute_batch("DROP TRIGGER block_staging")
        .unwrap();
    drop(core);

    let core = studio(temp.path(), fake.clone());
    assert!(core.queue_item_has_staged_images(&item.id).unwrap());
    core.retry_queue_item(&item.id, None).unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(
        core.list_queue().unwrap()[0].status,
        QueueStatus::MaybeProcessed
    );
    assert_eq!(fs::read(&file).unwrap(), damaged);
    assert!(core.remove_queue_item(&item.id).is_err());
    assert!(core.retouch_history(None, 10, 0).unwrap().is_empty());
    fs::write(&file, &journal).unwrap();
    core.retry_queue_item(&item.id, None).unwrap();
    core.wait_for_queue_idle().await;
    assert!(!file.exists());
    let saved = &core.list_queue().unwrap()[0];
    assert_eq!(saved.status, QueueStatus::Completed, "{:?}", saved.error);
    assert!(saved.error.as_ref().unwrap().contains("不会补发"));
    let versions = core.retouch_history(None, 10, 0).unwrap();
    assert_eq!(versions.len(), 2);
    assert_eq!(versions[0].role, "主体");
    assert_eq!(versions[1].role, "草稿");
    assert_eq!(calls(&fake), 1);
    assert!(core.retry_queue_item(&item.id, None).is_err());
}

#[tokio::test]
async fn no_charge_on_empty_selection_changed_source_or_failed_reservation() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    let original = source(&core);
    let mut edit = draft(&original.id);
    let mut all_protected = edit.clone();
    let selection = all_protected.selection.as_mut().unwrap();
    selection.protect = selection.paint.clone();
    assert!(core.estimate_retouch_cost(&all_protected).is_err());
    assert!(core.enqueue_retouch(all_protected, None).is_err());
    core.save_api_token(FIXTURE).unwrap();
    core.pause_queue().unwrap();
    core.db()
        .connection()
        .execute_batch(
            "CREATE TRIGGER block_snapshot BEFORE INSERT ON queue_retouch
         BEGIN SELECT RAISE(ABORT, 'offline test'); END;",
        )
        .unwrap();
    let token = core
        .estimate_retouch_cost(&edit)
        .unwrap()
        .allow_paid_spend_token;
    assert!(matches!(
        core.enqueue_retouch(edit.clone(), token.clone()),
        Err(StudioError::Database)
    ));
    assert!(core.list_queue().unwrap().is_empty());
    core.db()
        .connection()
        .execute_batch("DROP TRIGGER block_snapshot")
        .unwrap();
    let item = confirmed(&core, &edit);
    fs::write(&original.path, png(44)).unwrap();
    assert!(core.resume_queue(token.clone()).is_err());
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Paused);
    fs::write(&original.path, png(18)).unwrap();
    core.db()
        .connection()
        .execute_batch(
            "CREATE TRIGGER block_marker BEFORE INSERT ON queue_archive_jobs
         BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
    core.resume_queue(token).unwrap();
    core.wait_for_queue_idle().await;
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Failed);
    assert!(fake.calls().is_empty());
    core.db()
        .connection()
        .execute_batch("DROP TRIGGER block_marker")
        .unwrap();
    edit.request_id = "not-an-id".into();
    assert!(core.estimate_retouch_cost(&edit).is_err());
    assert!(matches!(
        core.retry_queue_item(&item.id, None),
        Err(StudioError::GuardrailConfirmationRequired(_))
    ));
    assert!(fake.calls().is_empty());
}

#[derive(Default)]
struct HeldRetouch {
    received: Notify,
    release: Notify,
    fake: FakeNovelAiGateway,
}

#[async_trait::async_trait]
impl NovelAiGateway for HeldRetouch {
    async fn fetch_account_state(&self, token: &str) -> StudioResult<AccountState> {
        self.fake.fetch_account_state(token).await
    }

    async fn retouch_image(
        &self,
        token: &str,
        request: RetouchRequest,
    ) -> StudioResult<RetouchResponse> {
        let response = self.fake.retouch_image(token, request).await;
        self.received.notify_one();
        self.release.notified().await;
        response
    }
}

#[tokio::test]
async fn running_retouch_owns_the_worker_and_cancellation_does_not_lose_a_late_result() {
    let temp = TempDir::new().unwrap();
    let held = Arc::new(HeldRetouch::default());
    held.fake.set_retouch(Ok(response(&["已返回"])));
    let core = studio(temp.path(), held.clone());
    core.save_api_token(FIXTURE).unwrap();
    let original = source(&core);
    let edit = draft(&original.id);
    let active = confirmed(&core, &edit);
    tokio::time::timeout(Duration::from_secs(20), held.received.notified())
        .await
        .unwrap();
    assert!(!core.can_install_update().unwrap());
    assert!(core.remove_queue_item(&active.id).is_err());
    assert!(core.retry_queue_item(&active.id, None).is_err());
    let ordinary = GenerationRecipe::default();
    let quote = core.estimate_cost(&ordinary).unwrap();
    core.enqueue_generation(ordinary, 1, quote.allow_paid_spend_token)
        .unwrap();
    let pending = confirmed(&core, &draft(&original.id));
    assert_eq!(pending.status, QueueStatus::Pending);
    assert_eq!(calls(&held.fake), 1);
    core.cancel_queue_item(&active.id).unwrap();
    core.save_api_token(REPLACEMENT).unwrap();
    let rows = core.list_queue().unwrap();
    assert_eq!(rows[0].status, QueueStatus::Running);
    assert_eq!(rows[1].status, QueueStatus::Paused);
    assert_eq!(rows[2].status, QueueStatus::Paused);
    held.release.notify_one();
    core.wait_for_queue_idle().await;
    assert_eq!(
        held.fake.calls().len(),
        1,
        "must not refresh a replacement credential"
    );
    let finished = &core.list_queue().unwrap()[0];
    assert_eq!(finished.status, QueueStatus::Completed);
    assert_eq!(finished.archived_image_ids.len(), 1);
    assert_protected(&read_indexed_png(core.db(), &finished.archived_image_ids[0]).unwrap());
    assert!(core.can_install_update().unwrap());
    let reservation = core.reserve_update_install().unwrap().unwrap();
    assert!(matches!(
        core.enqueue_retouch(draft(&original.id), None),
        Err(StudioError::Validation(_))
    ));
    drop(reservation);
}

#[tokio::test]
async fn last_preflight_pauses_before_higher_cost_and_partial_result_pauses_following_work() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    core.save_api_token(FIXTURE).unwrap();
    let original = source(&core);
    let edit = RetouchDraft {
        tool: RetouchTool::Variation,
        selection: None,
        count: 3,
        ..draft(&original.id)
    };
    core.pause_queue().unwrap();
    let mut item = confirmed(&core, &edit);
    confirmed(&core, &draft(&original.id));
    // Simulate dispatch of an old, lower approved limit after a pricing update.
    let mut rows = core.list_queue().unwrap();
    item.estimated_anlas -= 1;
    rows[0] = item;
    for row in &mut rows {
        row.status = QueueStatus::Pending;
    }
    store::update_queue_items(core.db(), &rows).unwrap();
    core.queue().state.lock().paused = false;
    core.queue().start_worker_if_idle(core.clone());
    core.wait_for_queue_idle().await;
    assert!(fake.calls().is_empty());
    let paused = core.list_queue().unwrap();
    assert!(paused.iter().all(|i| i.status == QueueStatus::Paused));
    assert!(paused[0].error.as_ref().unwrap().contains("增至"));
    let token = match core.resume_queue(None) {
        Err(StudioError::GuardrailConfirmationRequired(cost)) => cost.allow_paid_spend_token,
        other => panic!("missing fresh confirmation: {other:?}"),
    };
    fake.set_retouch(Ok(response(&["变体 1", "变体 2"])));
    core.resume_queue(token).unwrap();
    core.wait_for_queue_idle().await;
    let rows = core.list_queue().unwrap();
    assert_eq!(rows[0].status, QueueStatus::Completed);
    assert!(rows[0].error.as_ref().unwrap().contains("不会补发"));
    assert_eq!(rows[0].archived_image_ids.len(), 2);
    assert_eq!(rows[1].status, QueueStatus::Paused);
    assert_eq!(calls(&fake), 1);
}

#[tokio::test]
async fn explicit_rate_limit_retry_retains_one_receipt_and_obeys_the_limit() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    core.save_api_token(FIXTURE).unwrap();
    let original = source(&core);
    fake.push_retouch(Err(StudioError::RateLimited));
    fake.set_retouch(Ok(response(&["已返回"])));
    confirmed(&core, &draft(&original.id));
    core.wait_for_queue_idle().await;
    assert_eq!(calls(&fake), 2);
    assert_eq!(core.list_queue().unwrap()[0].status, QueueStatus::Completed);
    assert_eq!(core.retouch_history(None, 10, 0).unwrap().len(), 1);
    fake.set_retouch(Err(StudioError::RateLimited));
    confirmed(&core, &draft(&original.id));
    core.wait_for_queue_idle().await;
    assert_eq!(calls(&fake), 2 + 4);
    assert_eq!(core.list_queue().unwrap()[1].status, QueueStatus::Failed);
    assert_eq!(core.retouch_history(None, 10, 0).unwrap().len(), 1);
}

#[tokio::test]
async fn background_roles_follow_the_two_real_outputs_and_do_not_trigger_a_third_request() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    core.save_api_token(FIXTURE).unwrap();
    let original = source(&core);
    let edit = RetouchDraft {
        tool: RetouchTool::Background,
        selection: None,
        ..draft(&original.id)
    };
    fake.set_retouch(Ok(response(&["草稿", "成图"])));
    let item = confirmed(&core, &edit);
    core.wait_for_queue_idle().await;
    let row = &core.list_queue().unwrap()[0];
    assert_eq!(row.status, QueueStatus::Completed, "{:?}", row.error);
    assert!(row.error.is_none());
    assert_eq!(row.archived_image_ids.len(), 2);
    let versions = core.retouch_history(None, 10, 0).unwrap();
    assert_eq!(versions.len(), 2);
    for (i, v) in versions.iter().enumerate() {
        assert_eq!(v.role, ["草稿", "成图"][i]);
        assert_eq!(v.group_id, item.id);
        assert_eq!(v.ordinal, i as u32);
        assert_eq!(v.image.resolved.prompt, "cat, star hairpin");
        assert_eq!(v.image.resolved.negative_prompt, "blur");
        assert_eq!(v.image.resolved.seed, 77);
        assert_eq!(
            read_indexed_png(core.db(), &v.image.id).unwrap(),
            png(120 + i as u8)
        );
    }
    assert_eq!(calls(&fake), 1);
    assert_eq!(
        core.archive_summaries(None, None, None, false, 10, 0)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn source_recipe_is_the_effective_record_and_missing_parameters_are_explicit() {
    let temp = TempDir::new().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = studio(temp.path(), fake.clone());
    let original = source(&core);
    let (recipe, resolved) = source_recipe(core.db(), &original.id).unwrap();
    assert!(resolved);
    let recipe = recipe.unwrap();
    assert_eq!(recipe.model, ModelId::V5Full);
    assert_eq!(recipe.effort, EffortMode::High);
    assert_eq!(recipe.prompt, "cat, star hairpin");
    assert_eq!(recipe.seed, Some(77));
    assert!(recipe.img2img.is_none() && recipe.snippet_ids.is_empty());
    assert!(recipe.negative_verbatim);
    assert_eq!(recipe.quality_tags, QualityTags::None);
    let edit = draft(&original.id);
    let quote = core.estimate_retouch_cost(&edit).unwrap();
    core.db()
        .connection()
        .execute(
            "UPDATE archived_images SET recipe_json='{}' WHERE id=?1",
            [&original.id],
        )
        .unwrap();
    assert_eq!(
        source_recipe(core.db(), &original.id).unwrap(),
        (None, false)
    );
    let missing = core.estimate_retouch_cost(&edit).unwrap();
    assert!(missing
        .line_items
        .iter()
        .any(|line| line.label.contains("缺少来源参数")));
    assert_ne!(quote.allow_paid_spend_token, missing.allow_paid_spend_token);
    assert!(matches!(
        core.enqueue_retouch(edit, quote.allow_paid_spend_token),
        Err(StudioError::GuardrailConfirmationRequired(_))
    ));
    assert!(fake.calls().is_empty());
}

#[test]
fn receipt_verification_allows_fractional_slider_values_after_persistence() {
    let mut edit = draft("sample");
    for strength in [
        0.01,
        0.29,
        0.55,
        0.96,
        0.30000000000000004,
        0.39999999999999997,
        0.3000000000000001,
        0.5999999999999998,
        0.8100000000000002,
    ] {
        edit.strength = strength;
        let json = serde_json::to_string(&edit).unwrap();
        let restored: RetouchDraft = serde_json::from_str(&json).unwrap();
        assert_eq!(
            fingerprint(&edit).unwrap(),
            fingerprint(&restored).unwrap(),
            "strength {strength}"
        );
    }
}
