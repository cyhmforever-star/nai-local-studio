//! Durable response staging, independent of the configured archive directory.
use super::store;
use crate::{
    archive::{archive_png_as, queued_png_path, restore_staged_png, ArchiveDestination},
    db::StudioDb,
    domain::{ModelId, QueueItem},
    studio::StudioCore,
    StudioError, StudioResult,
};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, ErrorKind, Read, Write},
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
        None => match spool_count(db, item_id) {
            Some(count) => Ok(ArchiveJob::Received {
                model: serde_json::from_value(model.into()).map_err(|_| StudioError::Database)?,
                count,
            }),
            None => Ok(ArchiveJob::Attempted),
        },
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

/// A short-lived private journal covers interruption or failure during SQLite
/// staging. It is never removed until the whole response is in SQLite.
pub(super) fn stage(db: &StudioDb, item_id: &str, images: &[Vec<u8>]) -> Result<(), String> {
    let journal = if images.is_empty() || db.archive_recovery_dir().is_none() {
        Ok(false)
    } else {
        write_spool(db, item_id, images).map(|()| true)
    };
    match stage_sql(db, item_id, images) {
        Ok(()) => {
            discard_spool(db, item_id);
            Ok(())
        }
        Err(sql) => {
            let full = journal.as_ref().is_err_and(|err| {
                matches!(
                    err.kind(),
                    ErrorKind::StorageFull | ErrorKind::QuotaExceeded
                )
            }) || sql.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull);
            if matches!(journal, Ok(true)) {
                let action = if full {
                    "磁盘空间不足，请释放空间后重试。"
                } else {
                    "请恢复本地数据库写入后重试。"
                };
                return Err(format!("{RECEIVED} SQLite 暂存失败；{action}"));
            }
            let reason = if full {
                "磁盘空间不足"
            } else {
                "本地暂存无法写入"
            };
            Err(format!("{reason}，未能持久保存已收到的结果。{UNAVAILABLE}"))
        }
    }
}

fn stage_sql(db: &StudioDb, item_id: &str, images: &[Vec<u8>]) -> rusqlite::Result<()> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    if tx.execute(
        "UPDATE queue_archive_jobs SET received_count=?2 WHERE item_id=?1 AND received_count IS NULL",
        params![item_id, images.len()],
    )? != 1 {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    {
        let mut insert = tx.prepare(
            "INSERT INTO queue_archive_samples (item_id, ordinal, archive_id, png)
             VALUES (?1, ?2, ?3, ?4)",
        )?;
        for (ordinal, png) in images.iter().enumerate() {
            if insert.execute(params![
                item_id,
                ordinal,
                Uuid::new_v4().simple().to_string(),
                png
            ])? != 1
            {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
        }
    }
    if tx.query_row(
        "SELECT count(*) FROM queue_archive_samples WHERE item_id=?1",
        [item_id],
        |row| row.get::<_, usize>(0),
    )? != images.len()
    {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    tx.commit()?;
    Ok(())
}

// Same bounds as the native gateway. The journal filename is derived solely
// from the queue UUID and the database's own app-data location.
const MAX_BYTES: usize = 128 * 1024 * 1024;
const MAX_IMAGES: usize = 8;
const MAGIC: &[u8; 8] = b"NAIQPNG1";

fn invalid_spool() -> io::Error {
    ErrorKind::InvalidData.into()
}

fn spool_path(db: &StudioDb, id: &str) -> Option<PathBuf> {
    (Uuid::parse_str(id).ok()?.simple().to_string() == id).then_some(())?;
    Some(db.archive_recovery_dir()?.join(format!("{id}.stage")))
}

fn check_private(path: &Path, directory: bool) -> io::Result<Metadata> {
    let info = fs::symlink_metadata(path)?;
    if !(if directory {
        info.is_dir()
    } else {
        info.is_file()
    }) || fs::canonicalize(path)? != path
    {
        return Err(invalid_spool());
    }
    // Windows inherits the per-user app-data ACL; also reject reparse points.
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            return Err(invalid_spool());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let parent = fs::metadata(path.parent().unwrap())?;
        if info.mode() & 0o077 != 0
            || info.uid() != parent.uid()
            || parent.mode() & 0o022 != 0
            || (!directory && info.nlink() != 1)
        {
            return Err(invalid_spool());
        }
    }
    Ok(info)
}

fn sync_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

fn write_spool(db: &StudioDb, id: &str, images: &[Vec<u8>]) -> io::Result<()> {
    if !(1..=MAX_IMAGES).contains(&images.len())
        || images.iter().any(Vec::is_empty)
        || images
            .iter()
            .try_fold(0usize, |n, png| n.checked_add(png.len()))
            .is_none_or(|size| size > MAX_BYTES)
    {
        return Err(invalid_spool());
    }
    let path = spool_path(db, id).ok_or_else(invalid_spool)?;
    let dir = path.parent().unwrap();
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    let created = {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        options.mode(0o600);
        fs::DirBuilder::new().mode(0o700).create(dir)
    };
    #[cfg(not(unix))]
    let created = fs::create_dir(dir);
    match created {
        Ok(()) => sync_dir(dir.parent().unwrap())?,
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(err) => return Err(err),
    }
    check_private(dir, true)?;
    let mut file = options.open(&path)?;
    let mut complete = false;
    let result = (|| {
        check_private(&path, false)?;
        file.write_all(MAGIC)?;
        let count = [images.len() as u8];
        let mut digest = Sha256::new_with_prefix(id.as_bytes());
        digest.update(count);
        file.write_all(&count)?;
        for png in images {
            let size = (png.len() as u32).to_le_bytes();
            digest.update(size);
            digest.update(png);
            file.write_all(&size)?;
            file.write_all(png)?;
        }
        file.write_all(&digest.finalize())?;
        complete = true;
        file.sync_all()?;
        sync_dir(dir)
    })();
    if result.is_err() && !complete {
        drop(file);
        let _ = fs::remove_file(path);
    }
    result
}

fn open_spool(db: &StudioDb, id: &str) -> io::Result<(File, u8, usize)> {
    let path = spool_path(db, id).ok_or_else(invalid_spool)?;
    check_private(path.parent().unwrap(), true)?;
    let info = check_private(&path, false)?;
    let mut file = File::open(path)?;
    let opened = file.metadata()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (info.dev(), info.ino()) != (opened.dev(), opened.ino()) {
            return Err(invalid_spool());
        }
    }
    if !opened.is_file()
        || info.len() != opened.len()
        || opened.len() > (MAX_BYTES + MAGIC.len() + 1 + MAX_IMAGES * 4 + 32) as u64
    {
        return Err(invalid_spool());
    }
    let mut magic = [0; MAGIC.len()];
    let mut count = [0];
    file.read_exact(&mut magic)?;
    file.read_exact(&mut count)?;
    if &magic != MAGIC || !(1..=MAX_IMAGES).contains(&(count[0] as usize)) {
        return Err(invalid_spool());
    }
    let overhead = MAGIC.len() + 1 + count[0] as usize * 4 + 32;
    let bytes = (opened.len() as usize)
        .checked_sub(overhead)
        .filter(|n| *n <= MAX_BYTES)
        .ok_or_else(invalid_spool)?;
    Ok((file, count[0], bytes))
}

fn read_spool(db: &StudioDb, id: &str) -> io::Result<Vec<Vec<u8>>> {
    let (mut file, count, mut remaining) = open_spool(db, id)?;
    let mut digest = Sha256::new_with_prefix(id.as_bytes());
    digest.update([count]);
    let mut images = Vec::with_capacity(count.into());
    for _ in 0..count {
        let mut size = [0; 4];
        file.read_exact(&mut size)?;
        digest.update(size);
        let len = u32::from_le_bytes(size) as usize;
        if len == 0 || len > remaining {
            return Err(invalid_spool());
        }
        remaining -= len;
        let mut png = vec![0; len];
        file.read_exact(&mut png)?;
        digest.update(&png);
        images.push(png);
    }
    let mut checksum = [0; 32];
    file.read_exact(&mut checksum)?;
    if remaining != 0
        || checksum != <[u8; 32]>::from(digest.finalize())
        || file.read(&mut [0])? != 0
    {
        return Err(invalid_spool());
    }
    Ok(images)
}

pub(super) fn spool_count(db: &StudioDb, id: &str) -> Option<usize> {
    open_spool(db, id).ok().map(|(_, count, _)| count.into())
}

/// An unreadable journal can still hold the only copy. Protect its queue row.
pub(super) fn has_spool(db: &StudioDb, id: &str) -> bool {
    let Some(path) = spool_path(db, id) else {
        return false;
    };
    let result =
        check_private(path.parent().unwrap(), true).and_then(|_| fs::symlink_metadata(path));
    !result.is_err_and(|err| err.kind() == ErrorKind::NotFound)
}

pub(super) fn discard_spool(db: &StudioDb, id: &str) {
    let Some(path) = spool_path(db, id) else {
        return;
    };
    let dir = path.parent().unwrap();
    if check_private(dir, true).is_ok()
        && check_private(&path, false).is_ok()
        && fs::remove_file(&path).is_ok()
    {
        let _ = sync_dir(dir);
    }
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

/// The XY startup shortcut may release staging only for intact indexed PNGs.
pub(super) fn verified_for_xy(conn: &Connection, item: &QueueItem) -> StudioResult<bool> {
    let mut stmt = conn.prepare(
        "SELECT archive_id, png FROM queue_archive_samples WHERE item_id=?1 ORDER BY ordinal",
    )?;
    let mut rows = stmt.query([&item.id])?;
    for id in &item.archived_image_ids {
        let Some(row) = rows.next()? else {
            return Ok(false);
        };
        if row.get_ref(0)?.as_str().ok() != Some(id.as_str())
            || !crate::archive::staged_png_is_present(
                conn,
                id,
                row.get::<_, Vec<u8>>(1)?.as_slice(),
            )
        {
            return Ok(false);
        }
    }
    Ok(rows.next()?.is_none())
}

/// Stable IDs prevent duplicate rows, even if the process stops after archive
/// insertion but before queue progress is written.
pub(super) fn archive_received(
    core: &StudioCore,
    item: &mut QueueItem,
    dir: Option<&Path>,
    model: ModelId,
    count: usize,
) -> StudioResult<()> {
    let received: Option<usize> = core.db().connection().query_row(
        "SELECT received_count FROM queue_archive_jobs WHERE item_id=?1",
        [&item.id],
        |row| row.get(0),
    )?;
    if received.is_none() {
        let images = read_spool(core.db(), &item.id).map_err(|err| {
            StudioError::Validation(format!("无法读取本机应急暂存；已保留文件：{}", err.kind()))
        })?;
        if images.len() != count {
            return Err(StudioError::Database);
        }
        stage_sql(core.db(), &item.id, &images)?;
    }
    let samples = samples(core.db(), &item.id)?;
    if samples.len() != count {
        return Err(StudioError::Database);
    }
    discard_spool(core.db(), &item.id);
    let mut done = Vec::with_capacity(count);
    let mut events = Vec::new();
    let mut first_error = None;
    for sample in samples {
        let result = (|| {
            let bytes: Vec<u8> = core.db().connection().query_row(
                "SELECT png FROM queue_archive_samples WHERE item_id=?1 AND ordinal=?2",
                params![item.id, sample.ordinal],
                |row| row.get(0),
            )?;
            if let Some(archived) = restore_staged_png(core.db(), &sample.id, &bytes)? {
                return Ok(archived);
            }
            let resolved = item.resolved.as_ref().ok_or(StudioError::Database)?;
            let path = sample.target_path(core, &item.id, dir, model, resolved.seed)?;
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
                done.push(archived.id.clone());
                if !item.archived_image_ids.contains(&archived.id) {
                    events.push(archived);
                }
            }
            Err(err) => {
                first_error.get_or_insert(err);
            }
        }
    }
    if done != item.archived_image_ids {
        item.archived_image_ids = done;
        store::update_queue_item(core.db(), item)?;
    }
    for archived in events {
        core.event_sink().emit_archive_indexed(archived);
    }
    first_error.map_or(Ok(()), Err)
}
