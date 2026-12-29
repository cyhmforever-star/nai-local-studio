use super::*;
use crate::{
    archive::archive_generated_png,
    db::StudioDb,
    domain::{GeneratedArtifact, QueueStatus},
    gateway::{FakeNovelAiGateway, GatewayCall},
    retouch::{RetouchDraft, RetouchTool},
    retouch_history::history_dir,
    retouch_tools::RetouchResponse,
    vault::MemoryCredentialVault,
};
use std::sync::Arc;
use tempfile::tempdir;
use uuid::Uuid;

const PNG: &[u8] = include_bytes!("../../../icons/32x32.png");

fn edit(source_id: &str, tool: RetouchTool) -> RetouchDraft {
    RetouchDraft {
        source_id: source_id.into(),
        request_id: Uuid::new_v4().to_string(),
        tool,
        prompt: "test".into(),
        negative_prompt: String::new(),
        strength: 0.6,
        count: 1,
        emotion: "happy".into(),
        defry: 1,
        scale: 4,
        sketch: false,
        selection: None,
        blend: false,
        seed: Some(42),
    }
}

#[tokio::test]
async fn a_paused_job_and_a_partial_save_protect_sources_and_outputs_without_replay() {
    let tmp = tempdir().unwrap();
    let fake = Arc::new(FakeNovelAiGateway::default());
    let core = StudioCore::new(
        StudioDb::in_memory().unwrap(),
        Arc::new(MemoryCredentialVault::default()),
        fake.clone(),
    )
    .unwrap()
    .with_default_archive_dir(tmp.path());
    core.save_api_token("pst-offline-fixture").unwrap();
    let source = archive_generated_png(
        core.db(),
        &core.writable_archive_dir().unwrap(),
        PNG,
        &Default::default(),
        &Default::default(),
        None,
    )
    .unwrap();
    for count in [1, 2] {
        fake.push_retouch(Ok(RetouchResponse {
            artifact: GeneratedArtifact {
                images: vec![PNG.to_vec(); count],
            },
            roles: vec!["result".into(); count],
            interrupted: false,
        }));
    }
    let first = edit(&source.id, RetouchTool::Upscale);
    let quote = core.estimate_retouch_cost(&first).unwrap();
    core.enqueue_retouch(first.clone(), quote.allow_paid_spend_token)
        .unwrap();
    core.wait_for_queue_idle().await;
    let parent = core.list_queue().unwrap()[0].archived_image_ids[0].clone();
    let protected = |id: &String| {
        assert!(matches!(
            core.delete_retouch_versions(std::slice::from_ref(id)),
            Err(StudioError::Validation(msg)) if msg.contains("队列")
        ));
        core.read_archived_image_data_url(id).unwrap();
    };

    core.pause_queue().unwrap();
    let second = edit(&parent, RetouchTool::Background);
    let token = core
        .estimate_retouch_cost(&second)
        .unwrap()
        .allow_paid_spend_token;
    let item = core.enqueue_retouch(second.clone(), token.clone()).unwrap();
    assert_eq!(item.status, QueueStatus::Paused);
    protected(&parent);
    core.db()
        .connection()
        .execute_batch(
            "CREATE TEMP TRIGGER reject_second_output BEFORE INSERT ON retouch_history
         WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT,'offline fixture'); END;",
        )
        .unwrap();
    core.resume_queue(token).unwrap();
    core.wait_for_queue_idle().await;
    let pending = &core.list_queue().unwrap()[1];
    assert_eq!(pending.status, QueueStatus::MaybeProcessed);
    assert!(core.queue_item_has_staged_images(&item.id).unwrap());
    let child = pending.archived_image_ids[0].clone();
    protected(&parent);
    protected(&child);
    core.db()
        .connection()
        .execute_batch("DROP TRIGGER reject_second_output")
        .unwrap();
    core.retry_queue_item(&item.id, None).unwrap();
    core.wait_for_queue_idle().await;
    let saved = &core.list_queue().unwrap()[1];
    assert_eq!(saved.status, QueueStatus::Completed);
    let sibling = &saved.archived_image_ids[1];
    assert_eq!(
        core.delete_retouch_versions(&[parent, child]).unwrap(),
        None
    );
    core.read_archived_image_data_url(sibling).unwrap();
    core.estimate_retouch_cost(&edit(sibling, RetouchTool::Upscale))
        .unwrap();
    assert_eq!(core.reindex_archive().unwrap(), 0);
    assert_eq!(core.retouch_history(None, 100, 0).unwrap().len(), 1);
    core.clear_finished_queue().unwrap();
    for request in [first, second] {
        assert!(matches!(
            core.enqueue_retouch(request, None),
            Err(StudioError::MaybeProcessed(_))
        ));
    }
    // Exactly one can win if a confirmed deletion races a new submission.
    core.pause_queue().unwrap();
    let draft = edit(sibling, RetouchTool::Upscale);
    let quote = core.estimate_retouch_cost(&draft).unwrap();
    let gate = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let delete = scope.spawn(|| {
            gate.wait();
            core.delete_retouch_versions(std::slice::from_ref(sibling))
        });
        gate.wait();
        let enqueue = core.enqueue_retouch(draft, quote.allow_paid_spend_token);
        match delete.join().unwrap() {
            Ok(None) => assert!(matches!(enqueue, Err(StudioError::NotFound(_)))),
            Err(StudioError::Validation(msg)) if msg.contains("队列") => {
                assert_eq!(enqueue.unwrap().status, QueueStatus::Paused);
                core.read_archived_image_data_url(sibling).unwrap();
            }
            other => panic!("Unexpected delete result: {other:?}"),
        }
    });
    assert_eq!(
        fake.calls()
            .iter()
            .filter(|c| matches!(c, GatewayCall::RetouchImage { .. }))
            .count(),
        2
    );
}

#[test]
fn staging_refuses_late_replacements_and_rolls_back_prior_moves() {
    let tmp = tempdir().unwrap();
    let dir = history_dir(&fs::canonicalize(tmp.path()).unwrap()).unwrap();
    let image = dir.join("fixture.png");
    let json = dir.join("fixture.json");
    fs::write(&image, PNG).unwrap();
    fs::write(&json, b"original").unwrap();
    let mut staged = Staged::default();
    staged
        .stage(&dir, &image, &Identity::read(&image).unwrap())
        .unwrap();
    let original = Identity::read(&json).unwrap();
    fs::write(&json, b"different contents").unwrap();
    assert!(staged.stage(&dir, &json, &original).is_err());
    staged.restore(&dir).unwrap();
    assert_eq!(fs::read(image).unwrap(), PNG);
    assert_eq!(fs::read(json).unwrap(), b"different contents");
}

#[test]
fn cleanup_conflict_reports_a_warning_without_removing_the_replacement() {
    let tmp = tempdir().unwrap();
    let dir = history_dir(&fs::canonicalize(tmp.path()).unwrap()).unwrap();
    let image = dir.join("fixture.png");
    fs::write(&image, PNG).unwrap();
    let mut staged = Staged::default();
    staged
        .stage(&dir, &image, &Identity::read(&image).unwrap())
        .unwrap();
    let hidden = staged.files[0].1.to_path_buf();
    fs::write(&hidden, b"replacement").unwrap();
    let warning = staged.finish(&dir).unwrap();
    assert!(warning.contains("已从历史删除"));
    assert_eq!(fs::read(hidden).unwrap(), b"replacement");
}

#[test]
fn selection_publication_and_rollback_never_overwrite_a_new_file() {
    let tmp = tempdir().unwrap();
    let dir = history_dir(&fs::canonicalize(tmp.path()).unwrap()).unwrap();
    let gallery = dir.join(PICKS);
    let mut staged = Staged::default();
    fs::write(&gallery, b"external data").unwrap();
    assert!(staged.publish(&dir, Picks::default(), None).is_err());
    staged.restore(&dir).unwrap();
    assert_eq!(fs::read(&gallery).unwrap(), b"external data");
    let image = dir.join("fixture.png");
    fs::write(&image, PNG).unwrap();
    let mut staged = Staged::default();
    staged
        .stage(&dir, &image, &Identity::read(&image).unwrap())
        .unwrap();
    let backup = staged.files[0].1.to_path_buf();
    fs::write(&image, b"replacement").unwrap();
    assert!(staged.restore(&dir).is_err());
    assert_eq!(fs::read(&image).unwrap(), b"replacement");
    assert_eq!(fs::read(&backup).unwrap(), PNG);
}

#[test]
fn rollback_restores_exact_gallery_bytes_after_reusing_a_just_vacated_name() {
    let tmp = tempdir().unwrap();
    let dir = history_dir(&fs::canonicalize(tmp.path()).unwrap()).unwrap();
    let gallery = dir.join(PICKS);
    let original = b"{\n  \"selected\": {}\n}\n";
    fs::write(&gallery, original).unwrap();
    #[cfg(windows)]
    {
        // Deliberately separate the old creation time from the temporary
        // file's time even when Windows caches a just-vacated filename.
        use std::os::windows::fs::FileTimesExt;
        let file = fs::File::options().write(true).open(&gallery).unwrap();
        file.set_times(fs::FileTimes::new().set_created(SystemTime::UNIX_EPOCH))
            .unwrap();
    }
    let mut staged = Staged::default();
    let old = Identity::read(&gallery).unwrap();
    staged.publish(&dir, Picks::default(), Some(&old)).unwrap();
    assert_eq!(
        fs::read(&gallery).unwrap(),
        Picks::default().encode().unwrap()
    );
    staged.restore(&dir).unwrap();
    assert_eq!(fs::read(&gallery).unwrap(), original);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
}

#[test]
fn rollback_preserves_external_edits_even_at_the_same_length_and_timestamp() {
    let tmp = tempdir().unwrap();
    let dir = history_dir(&fs::canonicalize(tmp.path()).unwrap()).unwrap();
    let gallery = dir.join(PICKS);
    let original = b"{ \"selected\": {} }";
    fs::write(&gallery, original).unwrap();
    let mut staged = Staged::default();
    let old = Identity::read(&gallery).unwrap();
    staged.publish(&dir, Picks::default(), Some(&old)).unwrap();
    let backup = staged.files[0].1.to_path_buf();
    let timestamp = fs::metadata(&gallery).unwrap().modified().unwrap();
    let replacement = vec![b'x'; fs::read(&gallery).unwrap().len()];
    fs::write(&gallery, &replacement).unwrap();
    fs::File::options()
        .write(true)
        .open(&gallery)
        .unwrap()
        .set_modified(timestamp)
        .unwrap();
    assert!(staged.restore(&dir).is_err());
    assert_eq!(fs::read(&gallery).unwrap(), replacement);
    assert_eq!(fs::read(backup).unwrap(), original);
}
