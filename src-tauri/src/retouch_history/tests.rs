use super::*;
use crate::{
    archive::{
        archive_generated_png, query_archived_images, reindex_archive_directory, was_reindexed,
    },
    db::StudioDb,
    domain::{ArchivedImage, GenerationRecipe, Img2Img, ModelId, ResolvedPrompt, StudioSettings},
    gateway::FakeNovelAiGateway,
    metadata::embed_png_text_chunks,
    retouch::{RetouchTool, Selection},
    vault::MemoryCredentialVault,
};
use std::sync::Arc;
use tempfile::tempdir;

const PNG: &[u8] = include_bytes!("../../icons/32x32.png");

fn id() -> String {
    Uuid::new_v4().simple().to_string()
}

fn open(db: StudioDb, dir: &Path) -> StudioCore {
    StudioCore::new(
        db,
        Arc::new(MemoryCredentialVault::default()),
        Arc::new(FakeNovelAiGateway::default()),
    )
    .unwrap()
    .with_default_archive_dir(dir)
}

fn original(core: &StudioCore) -> ArchivedImage {
    let png = embed_png_text_chunks(
        PNG,
        &[(
            "Comment",
            r#"{"prompt":"portrait","seed":7,"model":"nai-diffusion-5-full"}"#,
        )],
    )
    .unwrap();
    archive_generated_png(
        core.db(),
        &core.writable_archive_dir().unwrap(),
        &png,
        &GenerationRecipe::default(),
        &ResolvedPrompt {
            prompt: "portrait".into(),
            seed: 7,
            ..Default::default()
        },
        None,
    )
    .unwrap()
}

struct Attempt {
    id: String,
    root: String,
    draft: RetouchDraft,
    group: String,
    ordinal: u32,
    role: String,
    png: Vec<u8>,
}

impl Attempt {
    fn new(root: &str, source: &str, prompt: &str) -> Self {
        let request_id = id();
        Self {
            id: id(),
            root: root.into(),
            group: format!("rt-{request_id}"),
            ordinal: 0,
            role: "result".into(),
            png: PNG.into(),
            draft: RetouchDraft {
                source_id: source.into(),
                request_id,
                tool: RetouchTool::Inpaint,
                prompt: prompt.into(),
                negative_prompt: "blurry".into(),
                strength: 0.35,
                count: 1,
                emotion: "happy".into(),
                defry: 1,
                scale: 4,
                sketch: false,
                selection: Some(Selection {
                    width: 32,
                    height: 32,
                    paint: vec![[0, 300]],
                    protect: vec![[10, 5]],
                }),
                blend: false,
                seed: Some(23),
            },
        }
    }

    fn path(&self, core: &StudioCore) -> PathBuf {
        let root = core.writable_archive_dir().unwrap();
        target_path(&history_dir(&root).unwrap(), &self.id).unwrap()
    }

    fn save(&self, core: &StudioCore) -> StudioResult<ArchivedImage> {
        archive_version(
            core.db(),
            VersionInput {
                id: &self.id,
                path: &self.path(core),
                png: &self.png,
                recipe: &GenerationRecipe {
                    prompt: self.draft.prompt.clone(),
                    // A malformed upstream input must not copy source pixels into
                    // the recoverable record or back into a future generation.
                    img2img: Some(Img2Img {
                        image_base64: "private-source".into(),
                        strength: 0.5,
                        noise: 0.0,
                    }),
                    ..Default::default()
                },
                resolved: &ResolvedPrompt {
                    prompt: self.draft.prompt.clone(),
                    seed: 23,
                    ..Default::default()
                },
                model: ModelId::V45Full,
                draft: &self.draft,
                root_id: &self.root,
                group_id: &self.group,
                ordinal: self.ordinal,
                role: &self.role,
            },
        )
    }
}

fn gallery(core: &StudioCore) -> Vec<String> {
    core.archive_summaries(None, None, None, false, 100, 0)
        .unwrap()
        .into_iter()
        .map(|v| v.id)
        .collect()
}

#[test]
fn only_picks_reach_the_gallery_and_survive_reopen_reindex_and_a_missing_original() {
    let tmp = tempdir().unwrap();
    let root = tmp.path().join("图库_%");
    let sqlite = tmp.path().join("test.sqlite");
    let core = open(StudioDb::open(&sqlite).unwrap(), &root);
    let source = original(&core);
    let smile = Attempt::new(&source.id, &source.id, "soft smile");
    smile.save(&core).unwrap();
    let star = Attempt::new(&source.id, &smile.id, "star clip");
    let bow = Attempt::new(&source.id, &smile.id, "bow clip");
    star.save(&core).unwrap();
    bow.save(&core).unwrap();
    assert_eq!(gallery(&core), [source.id.as_str()]);
    assert!(core.retouch_version(&source.id).unwrap().is_none());
    assert!(!core.retouch_source(&source.id).unwrap().is_retouch);
    assert!(core.star_archive_summary(&bow.id, true).unwrap().is_retouch);
    assert!(core
        .archive_summaries(None, None, None, true, 1, 0)
        .unwrap()
        .is_empty());
    assert!(
        query_archived_images(core.db(), Some("clip"), None, None, false, 1, 0)
            .unwrap()
            .is_empty()
    );

    core.set_retouch_gallery(std::slice::from_ref(&star.id), true)
        .unwrap();
    assert_eq!(gallery(&core), [star.id.as_str(), source.id.as_str()]);
    let selected = core
        .archive_summaries(
            Some("clip"),
            Some("star clip"),
            Some(ModelId::V45Full),
            false,
            1,
            0,
        )
        .unwrap();
    assert_eq!(selected[0].id, star.id);
    assert!(selected[0].is_retouch);
    assert!(core
        .list_archived_images(Some("bow".into()), None, None, false, 1, 0)
        .unwrap()
        .is_empty());
    assert_eq!(
        core.list_archived_images(None, None, None, false, 1, 1)
            .unwrap()[0]
            .id,
        source.id
    );
    core.clear_finished_queue().unwrap();
    drop(core);

    let core = open(StudioDb::open(&sqlite).unwrap(), &root);
    assert_eq!(core.reindex_archive().unwrap(), 0);
    assert_eq!(gallery(&core), [star.id.as_str(), source.id.as_str()]);
    let history = core.retouch_history(Some(&source.id), 100, 0).unwrap();
    assert_eq!(history.len(), 3);
    assert_eq!(history.iter().filter(|h| h.in_gallery).count(), 1);
    let picked = core.retouch_version(&star.id).unwrap().unwrap();
    assert_eq!(picked.root_id, source.id);
    assert_eq!(picked.source_id, smile.id);
    assert_eq!(picked.draft, star.draft);
    assert!(picked.in_gallery);
    assert_eq!(core.archive_details(&star.id).unwrap().prompt, "star clip");
    assert!(core.archived_recipe(&star.id).unwrap().img2img.is_none());
    let manifest = fs::read_to_string(star.path(&core).with_extension("json")).unwrap();
    assert!(!manifest.contains("private-source"));
    assert!(!manifest.contains(root.to_str().unwrap()));
    assert!(!serde_json::to_string(&history)
        .unwrap()
        .contains("imageBase64"));
    assert!(core
        .archive_thumbnail(&bow.id)
        .unwrap()
        .starts_with("data:image/png;base64,"));
    assert!(
        core.retouch_version(&bow.id)
            .unwrap()
            .unwrap()
            .image
            .starred
    );

    // Restoring just the archive, without a copied database, must recover
    // attempts that never had any embedded generation parameters.
    let rebuilt = open(StudioDb::in_memory().unwrap(), &root);
    assert_eq!(rebuilt.reindex_archive().unwrap(), 4);
    assert_eq!(rebuilt.reindex_archive().unwrap(), 0);
    assert_eq!(
        rebuilt
            .retouch_history(Some(&source.id), 100, 0)
            .unwrap()
            .len(),
        3
    );
    assert_eq!(
        rebuilt.retouch_source(&source.id).unwrap().resolved.prompt,
        "portrait"
    );
    assert_eq!(was_reindexed(rebuilt.db(), &source.id).unwrap(), Some(true));
    assert_eq!(was_reindexed(rebuilt.db(), &star.id).unwrap(), Some(false));
    assert!(
        rebuilt
            .retouch_version(&star.id)
            .unwrap()
            .unwrap()
            .in_gallery
    );
    assert_eq!(gallery(&rebuilt).len(), 2);
    drop(rebuilt);

    fs::rename(&source.path, tmp.path().join("moved.png")).unwrap();
    assert!(core.retouch_source(&source.id).is_err());
    core.delete_archived_image(&source.id, false).unwrap();
    assert_eq!(core.retouch_history(None, 100, 0).unwrap().len(), 3);
    assert_eq!(gallery(&core), [star.id.as_str()]);
    assert!(core.delete_archived_image(&star.id, true).is_err());
    core.delete_archived_image(&star.id, false).unwrap();
    assert!(gallery(&core).is_empty());
    assert_eq!(fs::read(star.path(&core)).unwrap(), PNG);
    assert_eq!(core.reindex_archive().unwrap(), 0);
    let rebuilt = open(StudioDb::in_memory().unwrap(), &root);
    assert_eq!(rebuilt.reindex_archive().unwrap(), 3);
    assert!(gallery(&rebuilt).is_empty());
    assert_eq!(
        rebuilt
            .retouch_version(&star.id)
            .unwrap()
            .unwrap()
            .source_id,
        smile.id
    );
}

#[test]
fn siblings_retain_roles_and_history_skips_missing_files_before_paging() {
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), tmp.path());
    let source = original(&core);
    let mut group = Attempt::new(&source.id, &source.id, "cutout");
    group.draft.tool = RetouchTool::Background;
    group.draft.selection = None;
    group.role = "matte".into();
    group.ordinal = 1;
    let second = group.save(&core).unwrap();
    group.id = id();
    group.ordinal = 0;
    group.role = "foreground".into();
    group.png =
        embed_png_text_chunks(PNG, &[("Comment", r#"{"prompt":"stale","seed":123}"#)]).unwrap();
    let first = group.save(&core).unwrap();
    let rows = core.retouch_history(None, 100, 0).unwrap();
    assert_eq!(rows[0].image.id, first.id);
    assert_eq!(rows[1].image.id, second.id);
    assert_eq!(rows[0].group_id, rows[1].group_id);
    assert_eq!(rows[0].role, "foreground");
    assert_eq!(rows[1].role, "matte");
    assert!(core.retouch_history(None, 0, 0).unwrap().is_empty());
    assert_eq!(
        core.retouch_history(None, 1, 1).unwrap()[0].image.id,
        second.id
    );
    assert!(core
        .retouch_history(Some("other"), 1, 0)
        .unwrap()
        .is_empty());
    core.set_retouch_gallery(&[first.id.clone(), second.id.clone()], true)
        .unwrap();
    assert_eq!(gallery(&core).len(), 3);
    let rebuilt = open(StudioDb::in_memory().unwrap(), tmp.path());
    assert_eq!(rebuilt.reindex_archive().unwrap(), 3);
    assert_eq!(
        rebuilt.retouch_source(&first.id).unwrap().resolved.prompt,
        "cutout"
    );
    fs::remove_file(&first.path).unwrap();
    assert_eq!(
        core.retouch_history(None, 1, 0).unwrap()[0].image.id,
        second.id
    );
    assert!(core.retouch_history(None, 1, 1).unwrap().is_empty());
    assert_eq!(gallery(&core).len(), 2);
}

#[test]
fn interrupted_publication_is_recoverable_without_duplicate_ids_or_unintended_visibility() {
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), tmp.path());
    let source = original(&core);
    let mut attempt = Attempt::new(&source.id, &source.id, "retouch");
    let path = attempt.path(&core);
    core.db()
        .connection()
        .execute_batch(
            "CREATE TRIGGER reject_history BEFORE INSERT ON retouch_history
         BEGIN SELECT RAISE(ABORT, 'out of space'); END;",
        )
        .unwrap();
    assert!(attempt.save(&core).is_err());
    assert_eq!(gallery(&core), [source.id.as_str()]);
    assert!(core.retouch_history(None, 10, 0).unwrap().is_empty());
    assert!(path.is_file() && path.with_extension("json").is_file());
    assert_eq!(
        core.db()
            .connection()
            .query_row("SELECT count(*) FROM archived_images", [], |r| r
                .get::<_, u32>(0))
            .unwrap(),
        1
    );
    core.db()
        .connection()
        .execute_batch("DROP TRIGGER reject_history")
        .unwrap();
    fs::remove_file(&path).unwrap();
    attempt.role = "different".into();
    assert!(attempt.save(&core).is_err());
    assert!(!path.exists());
    attempt.role = "result".into();
    let first = attempt.save(&core).unwrap();
    core.set_retouch_gallery(std::slice::from_ref(&first.id), true)
        .unwrap();
    core.star_archive_summary(&first.id, true).unwrap();
    core.delete_archived_image(&source.id, false).unwrap();
    fs::remove_file(&path).unwrap();
    let retry = attempt.save(&core).unwrap();
    assert_eq!(retry.id, first.id);
    assert!(retry.starred);
    assert_eq!(fs::read(&path).unwrap(), PNG);
    assert!(core.retouch_version(&first.id).unwrap().unwrap().in_gallery);
    assert_eq!(core.retouch_history(None, 10, 0).unwrap().len(), 1);
    assert_eq!(core.reindex_archive().unwrap(), 1);
    assert_eq!(core.retouch_source(&source.id).unwrap().id, source.id);
    fs::write(&path, b"different file").unwrap();
    assert!(attempt.save(&core).is_err());
    assert!(core.read_archived_image_data_url(&first.id).is_err());
    assert!(core
        .set_retouch_gallery(std::slice::from_ref(&first.id), true)
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), b"different file");
    let rebuilt = open(StudioDb::in_memory().unwrap(), tmp.path());
    assert_eq!(rebuilt.reindex_archive().unwrap(), 1);
    assert!(rebuilt.retouch_history(None, 10, 0).unwrap().is_empty());
}

#[test]
fn multi_select_is_atomic_and_directory_scoped_even_for_like_metacharacters() {
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), &tmp.path().join("art_%"));
    let source = original(&core);
    let first = Attempt::new(&source.id, &source.id, "first");
    let second = Attempt::new(&source.id, &source.id, "second");
    first.save(&core).unwrap();
    second.save(&core).unwrap();
    let batch = [first.id.clone(), second.id.clone()];
    core.set_retouch_gallery(&batch, true).unwrap();
    let wrong = [first.id.clone(), source.id.clone()];
    assert!(core.set_retouch_gallery(&wrong, false).is_err());
    assert_eq!(gallery(&core).len(), 3);
    assert!(core.set_retouch_gallery(&wrong, true).is_err());

    let directory = first.path(&core).parent().unwrap().to_path_buf();
    assert!(reindex_archive_directory(core.db(), &directory).is_err());
    let nested = directory.join("nested");
    fs::create_dir(&nested).unwrap();
    for invalid in [&directory, &nested] {
        assert_eq!(
            core.update_settings(StudioSettings {
                archive_dir: invalid.to_string_lossy().into_owned(),
                ..core.settings()
            }),
            Err(StudioError::InvalidArchiveDirectory)
        );
    }
    assert!(core.settings().archive_dir.is_empty());
    assert!(target_path(&directory, "../outside").is_err());
    let other = tmp.path().join("art_AX");
    fs::create_dir(&other).unwrap();
    core.update_settings(StudioSettings {
        archive_dir: other.to_string_lossy().into_owned(),
        ..core.settings()
    })
    .unwrap();
    history_dir(&core.writable_archive_dir().unwrap()).unwrap();
    assert!(gallery(&core).is_empty());
    assert!(core.retouch_history(None, 100, 0).unwrap().is_empty());
    assert!(core.retouch_version(&first.id).is_err());
    assert!(core.retouch_source(&second.id).is_err());
    assert!(core.set_retouch_gallery(&batch, false).is_err());
    assert!(core.archive_thumbnail(&first.id).is_err());
    assert!(core.delete_archived_image(&first.id, false).is_err());
    core.update_settings(StudioSettings::default()).unwrap();
    assert_eq!(gallery(&core).len(), 3);
    core.set_retouch_gallery(&batch, false).unwrap();
    assert_eq!(gallery(&core), [source.id.as_str()]);
    fs::write(directory.join("gallery.json"), b"not a studio file").unwrap();
    assert!(core.set_retouch_gallery(&batch, true).is_err());
    assert_eq!(
        fs::read(directory.join("gallery.json")).unwrap(),
        b"not a studio file"
    );
    assert_eq!(gallery(&core), [source.id.as_str()]);
    let rebuilt = open(StudioDb::in_memory().unwrap(), &tmp.path().join("art_%"));
    assert_eq!(rebuilt.reindex_archive().unwrap(), 3);
    assert_eq!(gallery(&rebuilt), [source.id.as_str()]);
}

#[cfg(unix)]
#[test]
fn private_directory_alias_is_blocked_at_selection_and_again_before_use() {
    use std::os::unix::fs::symlink;
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), &tmp.path().join("archive"));
    let original = original(&core);
    let mut edit = Attempt::new(&original.id, &original.id, "hidden");
    edit.png = embed_png_text_chunks(PNG, &[("Comment", r#"{"prompt":"hidden"}"#)]).unwrap();
    let edited = edit.save(&core).unwrap();
    let private = Path::new(&edited.path).parent().unwrap();
    let alias = tmp.path().join("alias");
    let settings = StudioSettings {
        archive_dir: alias.to_string_lossy().into_owned(),
        ..core.settings()
    };
    symlink(private, &alias).unwrap();
    assert_eq!(
        core.update_settings(settings.clone()),
        Err(StudioError::InvalidArchiveDirectory)
    );
    assert_eq!(
        reindex_archive_directory(core.db(), &alias),
        Err(StudioError::InvalidArchiveDirectory)
    );
    fs::remove_file(&alias).unwrap();
    symlink(core.writable_archive_dir().unwrap(), &alias).unwrap();
    core.update_settings(settings).unwrap();
    assert_eq!(gallery(&core), [original.id.as_str()]);
    fs::remove_file(&alias).unwrap();
    symlink(private, &alias).unwrap();
    assert_eq!(
        core.reindex_archive(),
        Err(StudioError::InvalidArchiveDirectory)
    );
    assert!(core
        .archive_summaries(None, None, None, false, 10, 0)
        .is_err());
    assert!(core.writable_archive_dir().is_err());
    core.update_settings(StudioSettings::default()).unwrap();
    assert_eq!(gallery(&core), [original.id.as_str()]);
    assert!(
        !core
            .retouch_version(&edited.id)
            .unwrap()
            .unwrap()
            .in_gallery
    );
}

#[cfg(unix)]
#[test]
fn redirected_history_is_neither_written_read_nor_rescanned() {
    use std::os::unix::fs::symlink;
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), &tmp.path().join("archive"));
    let source = original(&core);
    let edit = Attempt::new(&source.id, &source.id, "edit");
    edit.save(&core).unwrap();
    let root = core.writable_archive_dir().unwrap();
    let history = root.join(DIRECTORY);
    let moved = tmp.path().join("moved");
    fs::rename(&history, &moved).unwrap();
    symlink(&moved, &history).unwrap();
    assert!(history_dir(&root).is_err());
    assert!(core.retouch_source(&edit.id).is_err());
    assert!(core.retouch_history(None, 1, 0).is_err());
    assert!(core.set_retouch_gallery(&[edit.id], true).is_err());
    assert!(!moved.join("gallery.json").exists());
    let rebuilt = open(StudioDb::in_memory().unwrap(), &root);
    assert_eq!(rebuilt.reindex_archive().unwrap(), 1);
    assert_eq!(gallery(&rebuilt).len(), 1);
}

#[test]
fn v4_upgrade_preserves_legacy_visibility_and_rolls_back_a_conflicting_schema() {
    let tmp = tempdir().unwrap();
    for conflict in [false, true] {
        let sqlite = tmp.path().join(format!("test-{conflict}.sqlite"));
        let core = open(StudioDb::open(&sqlite).unwrap(), tmp.path());
        let source = original(&core);
        core.star_archive_summary(&source.id, true).unwrap();
        core.db()
            .connection()
            .execute_batch(
                "DROP TABLE queue_retouch;
             DROP TABLE retouch_receipts;
             DROP TABLE retouch_history;
             ALTER TABLE archived_images DROP COLUMN reindexed;
             PRAGMA user_version=4;",
            )
            .unwrap();
        if conflict {
            core.db()
                .connection()
                .execute_batch(
                    "CREATE TABLE retouch_receipts (item_id TEXT, draft_sha256 TEXT);
                 INSERT INTO retouch_receipts VALUES ('legacy', 'keep');",
                )
                .unwrap();
        }
        drop(core);
        if conflict {
            assert!(matches!(
                StudioDb::open(&sqlite),
                Err(StudioError::Database)
            ));
            let conn = rusqlite::Connection::open(&sqlite).unwrap();
            assert_eq!(
                conn.pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))
                    .unwrap(),
                4
            );
            assert_eq!(
                conn.query_row("SELECT draft_sha256 FROM retouch_receipts", [], |row| {
                    row.get::<_, String>(0)
                })
                .unwrap(),
                "keep"
            );
            assert_eq!(
                conn.query_row(
                    "SELECT count(*) FROM sqlite_schema WHERE name='retouch_history'",
                    [],
                    |r| r.get::<_, u32>(0)
                )
                .unwrap(),
                0
            );
        } else {
            for _ in 0..2 {
                let core = open(StudioDb::open(&sqlite).unwrap(), tmp.path());
                assert_eq!(
                    core.db()
                        .connection()
                        .pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))
                        .unwrap(),
                    5
                );
                assert_eq!(was_reindexed(core.db(), &source.id).unwrap(), None);
                assert!(core.retouch_source(&source.id).unwrap().starred);
                assert_eq!(gallery(&core), [source.id.as_str()]);
                assert!(core.retouch_history(None, 10, 0).unwrap().is_empty());
            }
        }
    }
}

#[test]
fn a_lost_pick_file_recovers_all_known_choices_and_never_binds_a_replacement_original() {
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), tmp.path());
    let source = original(&core);
    let first = Attempt::new(&source.id, &source.id, "first");
    let second = Attempt::new(&source.id, &source.id, "second");
    first.save(&core).unwrap();
    second.save(&core).unwrap();
    core.set_retouch_gallery(std::slice::from_ref(&first.id), true)
        .unwrap();
    let history = first.path(&core).parent().unwrap().to_owned();
    fs::remove_file(history.join("gallery.json")).unwrap();
    core.set_retouch_gallery(std::slice::from_ref(&second.id), true)
        .unwrap();

    // An unrelated PNG at the original's former filename must not become the
    // comparison source just because both images have the same dimensions.
    fs::write(
        &source.path,
        embed_png_text_chunks(PNG, &[("Comment", r#"{"prompt":"another image"}"#)]).unwrap(),
    )
    .unwrap();
    let rebuilt = open(StudioDb::in_memory().unwrap(), tmp.path());
    assert_eq!(rebuilt.reindex_archive().unwrap(), 3);
    assert!(rebuilt.retouch_source(&source.id).is_err());
    assert_eq!(gallery(&rebuilt).len(), 3);
    let history = rebuilt.retouch_history(Some(&source.id), 10, 0).unwrap();
    assert_eq!(history.len(), 2);
    assert!(history.iter().all(|entry| entry.in_gallery));
}

#[test]
fn a_retried_sibling_keeps_its_indexed_path_when_the_destination_changes() {
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), &tmp.path().join("old"));
    let source = original(&core);
    let mut edit = Attempt::new(&source.id, &source.id, "first");
    let image = edit.save(&core).unwrap();
    fs::remove_file(&image.path).unwrap();
    let new_dir = tmp.path().join("new");
    fs::create_dir(&new_dir).unwrap();
    core.update_settings(StudioSettings {
        archive_dir: new_dir.to_string_lossy().into_owned(),
        ..core.settings()
    })
    .unwrap();
    let proposed = edit.path(&core);
    edit.png = embed_png_text_chunks(PNG, &[("Comment", r#"{"prompt":"unexpected"}"#)]).unwrap();
    assert!(edit.save(&core).is_err());
    assert!(!Path::new(&image.path).exists());
    edit.png = PNG.into();
    let restored = edit.save(&core).unwrap();
    assert_eq!(image.path, restored.path);
    assert_eq!(fs::read(&image.path).unwrap(), PNG);
    assert!(!proposed.exists() && !proposed.with_extension("json").exists());
    assert!(core.retouch_history(None, 10, 0).unwrap().is_empty());
}

fn picked_pair(core: &StudioCore) -> (ArchivedImage, [String; 2], PathBuf) {
    let source = original(core);
    let mut attempt = Attempt::new(&source.id, &source.id, "variations");
    attempt.draft.tool = RetouchTool::Variation;
    attempt.draft.selection = None;
    attempt.draft.count = 2;
    let ids = [0, 1].map(|ordinal| {
        attempt.ordinal = ordinal;
        attempt.id = id();
        attempt.save(core).unwrap().id
    });
    core.set_retouch_gallery(&ids, true).unwrap();
    let dir = core.writable_archive_dir().unwrap().join(DIRECTORY);
    (source, ids, dir)
}

// Compare bytes, not just visibility. Missing or redirected PNGs are already
// hidden by the history list before the user's stale selection is submitted.
#[track_caller]
fn rejected_delete(core: &StudioCore, ids: &[String], dir: &Path) -> StudioError {
    let files = || {
        fs::read_dir(dir)
            .unwrap()
            .map(Result::unwrap)
            .filter(|entry| entry.path().is_file())
            .map(|entry| (entry.file_name(), fs::read(entry.path()).unwrap()))
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    let rows = || serde_json::to_value(core.retouch_history(None, 100, 0).unwrap()).unwrap();
    let before = (files(), rows());
    let error = core.delete_retouch_versions(ids).unwrap_err();
    assert!(files() == before.0, "failed deletion changed files on disk");
    assert_eq!(rows(), before.1);
    error
}

#[test]
fn delete_versions_removes_only_selected_files_and_picks_across_restart_and_reindex() {
    let tmp = tempdir().unwrap();
    let root = tmp.path().join("art");
    let sqlite = tmp.path().join("studio.sqlite");
    let core = open(StudioDb::open(&sqlite).unwrap(), &root);
    let (source, [parent, sibling], dir) = picked_pair(&core);
    let source_png = fs::read(&source.path).unwrap();
    let parent_version = core.retouch_version(&parent).unwrap().unwrap();
    let hidden = Attempt::new(&source.id, &source.id, "only in history");
    hidden.save(&core).unwrap();
    let child = Attempt::new(&source.id, &parent, "child");
    child.save(&core).unwrap();
    core.set_retouch_gallery(std::slice::from_ref(&child.id), true)
        .unwrap();
    core.star_archive_summary(&parent, true).unwrap();
    let child_manifest = child.path(&core).with_extension("json");
    let child_bytes = fs::read(&child_manifest).unwrap();

    core.delete_retouch_versions(&[]).unwrap();
    core.delete_retouch_versions(std::slice::from_ref(&parent))
        .unwrap();
    assert_eq!(gallery(&core).len(), 3);
    assert_eq!(core.retouch_history(None, 10, 0).unwrap().len(), 3);
    let kept = core.retouch_version(&sibling).unwrap().unwrap();
    assert_eq!(kept.group_id, parent_version.group_id);
    assert_eq!(kept.ordinal, 1);
    assert!(kept.in_gallery);
    assert!(matches!(
        rejected_delete(&core, &[sibling.clone(), parent.clone()], &dir),
        StudioError::NotFound(_)
    ));
    core.delete_retouch_versions(&[sibling.clone(), hidden.id.clone(), sibling.clone()])
        .unwrap();
    for id in [&parent, &sibling, &hidden.id] {
        let path = target_path(&dir, id).unwrap();
        assert!(!path.exists() && !path.with_extension("json").exists());
        assert!(core.retouch_source(id).is_err());
    }
    assert_eq!(fs::read(&source.path).unwrap(), source_png);
    assert_eq!(fs::read(&child_manifest).unwrap(), child_bytes);
    let picks: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("gallery.json")).unwrap()).unwrap();
    assert_eq!(picks["selected"].as_object().unwrap().len(), 1);
    assert!(picks["selected"].get(&child.id).is_some());
    // Only the surviving PNG, its sidecar and the gallery picks should remain.
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);
    drop(core);

    for (db, added) in [
        (StudioDb::open(&sqlite).unwrap(), 0),
        (StudioDb::in_memory().unwrap(), 2),
    ] {
        let core = open(db, &root);
        assert_eq!(core.reindex_archive().unwrap(), added);
        assert_eq!(core.reindex_archive().unwrap(), 0);
        let history = core.retouch_history(None, 10, 0).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].image.id, child.id);
        assert_eq!(history[0].source_id, parent);
        assert_eq!(history[0].root_id, source.id);
        assert!(history[0].in_gallery);
        assert_eq!(gallery(&core).len(), 2);
        assert!(core.retouch_source(&source.id).is_ok());
        assert!(core.read_archived_image_data_url(&child.id).is_ok());
    }
}

#[test]
fn delete_versions_rejects_originals_unknown_ids_and_other_archive_roots_as_a_batch() {
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), &tmp.path().join("art_%"));
    let (source, ids, dir) = picked_pair(&core);
    for invalid in [source.id.clone(), id()] {
        assert!(matches!(
            rejected_delete(&core, &[ids[0].clone(), invalid], &dir),
            StudioError::NotFound(_)
        ));
    }
    rejected_delete(&core, &[ids[0].clone(), "../outside".into()], &dir);
    assert!(Path::new(&source.path).is_file());
    let other_root = tmp.path().join("art_AX");
    fs::create_dir(&other_root).unwrap();
    core.update_settings(StudioSettings {
        archive_dir: other_root.to_string_lossy().into_owned(),
        ..core.settings()
    })
    .unwrap();
    let (_, local, local_dir) = picked_pair(&core);
    assert!(matches!(
        rejected_delete(&core, &[local[0].clone(), ids[1].clone()], &local_dir),
        StudioError::NotFound(_)
    ));
    core.update_settings(StudioSettings::default()).unwrap();
    assert_eq!(gallery(&core).len(), 3);
    assert_eq!(core.retouch_history(None, 10, 0).unwrap().len(), 2);
    for id in ids {
        assert!(target_path(&dir, &id)
            .unwrap()
            .with_extension("json")
            .is_file());
    }
}

#[test]
fn delete_versions_rejects_replaced_png_sidecar_and_damaged_picks_without_partial_removal() {
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), tmp.path());
    let (_, ids, dir) = picked_pair(&core);
    let png = target_path(&dir, &ids[1]).unwrap();
    let json = png.with_extension("json");
    let original_json = fs::read(&json).unwrap();
    for path in [&png, &json] {
        let bytes = fs::read(path).unwrap();
        fs::remove_file(path).unwrap();
        rejected_delete(&core, &ids, &dir);
        fs::write(path, bytes).unwrap();
    }

    // Both attempts have byte-identical PNGs. A valid sidecar belonging to the
    // other attempt must still be rejected, as must a change to just the draft.
    let other = target_path(&dir, &ids[0]).unwrap().with_extension("json");
    fs::write(&json, fs::read(other).unwrap()).unwrap();
    rejected_delete(&core, &ids, &dir);
    for field in ["draft", "recipe", "resolved"] {
        let mut altered: serde_json::Value = serde_json::from_slice(&original_json).unwrap();
        altered[field]["prompt"] = "other text".into();
        fs::write(&json, serde_json::to_vec(&altered).unwrap()).unwrap();
        rejected_delete(&core, &ids, &dir);
    }
    fs::write(&json, &original_json).unwrap();
    let replacement = embed_png_text_chunks(PNG, &[("Comment", "another picture")]).unwrap();
    fs::write(&png, &replacement).unwrap();
    rejected_delete(&core, &ids, &dir);
    let mut forged: serde_json::Value = serde_json::from_slice(&original_json).unwrap();
    forged["pngSha256"] = crate::vibe::image_sha256(&replacement).into();
    fs::write(&json, serde_json::to_vec(&forged).unwrap()).unwrap();
    rejected_delete(&core, &ids, &dir);
    fs::write(&png, PNG).unwrap();
    fs::write(&json, original_json).unwrap();
    fs::write(dir.join("gallery.json"), b"unrelated file").unwrap();
    rejected_delete(&core, &ids, &dir);
    assert_eq!(gallery(&core).len(), 3);
}

#[cfg(unix)]
#[test]
fn delete_versions_rejects_shared_files_and_symlinks_even_for_identical_contents() {
    use std::os::unix::fs::symlink;
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), &tmp.path().join("art"));
    let (_, ids, dir) = picked_pair(&core);
    let png = target_path(&dir, &ids[1]).unwrap();
    for path in [
        png.clone(),
        png.with_extension("json"),
        dir.join("gallery.json"),
    ] {
        let outside = tmp.path().join(path.file_name().unwrap());
        let original = fs::read(&path).unwrap();
        fs::hard_link(&path, &outside).unwrap();
        rejected_delete(&core, &ids, &dir);
        assert_eq!(fs::read(&outside).unwrap(), original);
        fs::remove_file(&outside).unwrap();
        fs::rename(&path, &outside).unwrap();
        symlink(&outside, &path).unwrap();
        rejected_delete(&core, &ids, &dir);
        assert_eq!(fs::read_link(&path).unwrap(), outside);
        assert_eq!(fs::read(&outside).unwrap(), original);
        fs::remove_file(&path).unwrap();
        fs::rename(&outside, &path).unwrap();
    }
    let moved = tmp.path().join("redirect");
    fs::rename(&dir, &moved).unwrap();
    symlink(&moved, &dir).unwrap();
    assert!(core.delete_retouch_versions(&ids).is_err());
    fs::remove_file(&dir).unwrap();
    fs::rename(&moved, &dir).unwrap();
    assert_eq!(gallery(&core).len(), 3);
    for id in ids {
        assert!(target_path(&dir, &id)
            .unwrap()
            .with_extension("json")
            .is_file());
    }
}

#[test]
fn delete_versions_rolls_back_files_and_picks_on_second_sql_delete_or_commit_failure() {
    let tmp = tempdir().unwrap();
    let core = open(StudioDb::in_memory().unwrap(), tmp.path());
    let (source, ids, dir) = picked_pair(&core);
    core.db()
        .connection()
        .execute_batch(
            "CREATE TEMP TRIGGER reject_second BEFORE DELETE ON archived_images
         WHEN (SELECT count(*) FROM archived_images) = 2
         BEGIN SELECT RAISE(ABORT, 'second row failed'); END;",
        )
        .unwrap();
    assert_eq!(rejected_delete(&core, &ids, &dir), StudioError::Database);
    // Deferred constraints fail only after all row removals and recovery-file
    // updates have succeeded. The earlier trigger instead aborts midway.
    core.db()
        .connection()
        .execute_batch(
            "DROP TRIGGER reject_second;
             CREATE TEMP TABLE available_keys(id INTEGER PRIMARY KEY);
             CREATE TEMP TABLE deferred_failure(
                id INTEGER REFERENCES available_keys(id) DEFERRABLE INITIALLY DEFERRED
             );
             CREATE TEMP TRIGGER reject_commit AFTER DELETE ON archived_images
             BEGIN INSERT INTO deferred_failure VALUES (1); END;",
        )
        .unwrap();
    let picks = dir.join("gallery.json");
    let original: serde_json::Value = serde_json::from_slice(&fs::read(&picks).unwrap()).unwrap();
    let pretty = serde_json::to_vec_pretty(&original).unwrap();
    fs::write(&picks, &pretty).unwrap();
    assert_eq!(rejected_delete(&core, &ids, &dir), StudioError::Database);
    // With one surviving pick a new recovery file would be published even
    // when absent before the operation. A failed commit must undo that too.
    fs::remove_file(&picks).unwrap();
    assert_eq!(
        rejected_delete(&core, &ids[..1], &dir),
        StudioError::Database
    );
    assert!(!picks.exists());
    fs::write(&picks, pretty).unwrap();
    core.db()
        .connection()
        .execute_batch("DROP TRIGGER reject_commit")
        .unwrap();
    let rebuilt = open(StudioDb::in_memory().unwrap(), tmp.path());
    assert_eq!(rebuilt.reindex_archive().unwrap(), 3);
    assert_eq!(gallery(&rebuilt).len(), 3);
    core.delete_retouch_versions(&ids).unwrap();
    assert_eq!(gallery(&core), [source.id]);
    assert!(core.retouch_history(None, 10, 0).unwrap().is_empty());
}

#[test]
fn delete_versions_preserves_other_picks_with_a_missing_recovery_file_or_incomplete_index() {
    for missing_file in [true, false] {
        let tmp = tempdir().unwrap();
        let core = open(StudioDb::in_memory().unwrap(), tmp.path());
        let (source, ids, dir) = picked_pair(&core);
        if missing_file {
            fs::remove_file(dir.join("gallery.json")).unwrap();
        } else {
            // The second version still exists on disk but hasn't been rescanned.
            core.db()
                .connection()
                .execute("DELETE FROM archived_images WHERE id=?1", [&ids[1]])
                .unwrap();
        }
        core.delete_retouch_versions(&ids[..1]).unwrap();
        let rebuilt = open(StudioDb::in_memory().unwrap(), tmp.path());
        assert_eq!(rebuilt.reindex_archive().unwrap(), 2);
        let picks = gallery(&rebuilt);
        assert_eq!(picks.len(), 2);
        assert!(picks.contains(&source.id) && picks.contains(&ids[1]));
    }
}
