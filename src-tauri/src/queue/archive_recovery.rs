//! Durable response staging, independent of the configured archive directory.
use super::store;
use crate::{
    archive::{archive_png_as, queued_png_path, ArchiveDestination},
    db::StudioDb,
    domain::{ModelId, QueueItem},
    studio::StudioCore,
    StudioError, StudioResult,
};
use rusqlite::{params, OptionalExtension};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(super) const RECEIVED: &str =
    "已收到生成结果；图片已暂存在本机。请检查归档目录后重试，重试只写本地，不会再次生成或扣费。";
pub(super) const UNAVAILABLE: &str =
    "生成可能已经提交，但没有完整暂存结果；为防止重复扣费，不会重发此队列项。请核对 NovelAI 余额。";

pub(super) enum ArchiveJob {
    Attempted,
    Received { model: ModelId, count: usize },
}

pub(super) fn lookup(db: &StudioDb, item_id: &str) -> StudioResult<Option<ArchiveJob>> {
    let job: Option<(String, Option<usize>)> = db
        .connection()
        .query_row(
            "SELECT effective_model, received_count FROM queue_archive_jobs WHERE item_id=?1",
            [item_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    job.map(|(model, count)| match count {
        Some(count) => Ok(ArchiveJob::Received {
            model: serde_json::from_value(model.into()).map_err(|_| StudioError::Database)?,
            count,
        }),
        None => Ok(ArchiveJob::Attempted),
    })
    .transpose()
}

/// Leave a durable no-resend marker if staging itself fails or is interrupted.
pub(super) fn begin(db: &StudioDb, item_id: &str, model: ModelId) -> StudioResult<()> {
    db.connection().execute(
        "INSERT INTO queue_archive_jobs (item_id, effective_model) VALUES (?1, ?2)",
        params![item_id, model.as_str()],
    )?;
    Ok(())
}

/// Keep the existing explicit retry policy when the gateway returned an error,
/// not images. A process interrupted before this decision fails closed.
pub(super) fn forget_failed_request(db: &StudioDb, item_id: &str) -> StudioResult<()> {
    db.connection().execute(
        "DELETE FROM queue_archive_jobs WHERE item_id=?1 AND received_count IS NULL",
        [item_id],
    )?;
    Ok(())
}

/// Commit every returned sample together, before touching the user archive.
pub(super) fn stage(db: &StudioDb, item_id: &str, images: &[Vec<u8>]) -> StudioResult<()> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    if tx.execute(
        "UPDATE queue_archive_jobs SET received_count=?2 WHERE item_id=?1 AND received_count IS NULL",
        params![item_id, images.len()],
    )? != 1 {
        return Err(StudioError::Database);
    }
    {
        let mut insert = tx.prepare(
            "INSERT INTO queue_archive_samples (item_id, ordinal, archive_id, png)
             VALUES (?1, ?2, ?3, ?4)",
        )?;
        for (ordinal, png) in images.iter().enumerate() {
            insert.execute(params![
                item_id,
                ordinal,
                Uuid::new_v4().simple().to_string(),
                png
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

struct Sample {
    ordinal: usize,
    id: String,
    path: Option<String>,
}

fn samples(db: &StudioDb, item_id: &str) -> StudioResult<Vec<Sample>> {
    let conn = db.connection();
    let mut stmt = conn.prepare(
        "SELECT ordinal, archive_id, target_path FROM queue_archive_samples WHERE item_id=?1 ORDER BY ordinal",
    )?;
    let rows = stmt.query_map([item_id], |row| {
        Ok(Sample {
            ordinal: row.get(0)?,
            id: row.get(1)?,
            path: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

impl Sample {
    fn target_path(
        &self,
        core: &StudioCore,
        item_id: &str,
        dir: Option<&Path>,
        model: ModelId,
        seed: u64,
    ) -> StudioResult<PathBuf> {
        // Reuse a published-but-not-indexed file even if settings have changed.
        // When nothing was written, allow retry into a newly chosen directory.
        if let Some(path) = self.path.as_deref() {
            match fs::symlink_metadata(path) {
                Ok(_) => return Ok(path.into()),
                Err(err) if err.kind() == ErrorKind::NotFound => {}
                Err(err) => return Err(err.into()),
            }
        }
        let dir = dir
            .map(Path::to_owned)
            .map_or_else(|| core.writable_archive_dir(), Ok)?;
        let path = queued_png_path(&dir, &self.id, model, seed);
        let utf8 = path.to_str().ok_or(StudioError::InvalidArchiveDirectory)?;
        if core.db().connection().execute(
            "UPDATE queue_archive_samples SET target_path=?3 WHERE item_id=?1 AND ordinal=?2",
            params![item_id, self.ordinal, utf8],
        )? != 1
        {
            return Err(StudioError::Database);
        }
        Ok(path)
    }
}

/// Index one sample at a time. Persist progress before publishing its event;
/// even if the process stops after indexing, stable IDs prevent duplicate rows.
pub(super) fn archive_received(
    core: &StudioCore,
    item: &mut QueueItem,
    dir: Option<&Path>,
    model: ModelId,
    count: usize,
) -> StudioResult<()> {
    let samples = samples(core.db(), &item.id)?;
    if samples.len() != count {
        return Err(StudioError::Database);
    }
    let mut done = 0;
    let mut first_error = None;
    for sample in samples {
        if item.archived_image_ids.contains(&sample.id) {
            done += 1;
            continue;
        }
        let result = (|| {
            let resolved = item.resolved.as_ref().ok_or(StudioError::Database)?;
            let path = sample.target_path(core, &item.id, dir, model, resolved.seed)?;
            let bytes: Vec<u8> = core.db().connection().query_row(
                "SELECT png FROM queue_archive_samples WHERE item_id=?1 AND ordinal=?2",
                params![item.id, sample.ordinal],
                |row| row.get(0),
            )?;
            archive_png_as(
                core.db(),
                ArchiveDestination::Staged {
                    id: &sample.id,
                    path: &path,
                },
                &bytes,
                &item.recipe,
                resolved,
                model,
                None,
            )
        })();
        match result {
            Ok(archived) => {
                item.archived_image_ids.insert(done, archived.id.clone());
                store::update_queue_item(core.db(), item)?;
                core.event_sink().emit_archive_indexed(archived);
                done += 1;
            }
            Err(err) => {
                first_error.get_or_insert(err);
            }
        }
    }
    first_error.map_or(Ok(()), Err)
}
