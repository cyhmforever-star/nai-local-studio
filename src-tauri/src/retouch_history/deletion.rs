//! Permanent deletion is separate from removing a gallery pick. Only a
//! verified PNG and its own immutable record are eligible for removal.
use super::{
    canonical_root, check_dir,
    records::verify_for_deletion,
    target_path, valid_id,
    visibility::{Picks, PICKS},
    DIRECTORY,
};
use crate::{
    archive::{db_path, missing, read_regular_file, sync_archive_dir},
    StudioCore, StudioError, StudioResult,
};
use rusqlite::{params, Connection};
use std::{
    collections::BTreeSet,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    time::SystemTime,
};
use tempfile::TempPath;

#[cfg(test)]
mod tests;

fn changed() -> StudioError {
    StudioError::Validation("微调历史文件已更改，请刷新后重试。".into())
}

/// Validate large files before taking the submission and database locks.
/// Check file identity again when moving each directory entry.
#[derive(Clone, PartialEq)]
struct Identity {
    len: u64,
    modified: SystemTime,
    #[cfg(unix)]
    inode: (u64, u64),
    #[cfg(windows)]
    created: SystemTime,
}

impl Identity {
    fn read(path: &Path) -> StudioResult<Self> {
        let info = fs::symlink_metadata(path)?;
        if !info.is_file() || fs::canonicalize(path)? != path {
            return Err(changed());
        }
        Self::from_metadata(info)
    }

    fn from_metadata(info: fs::Metadata) -> StudioResult<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        #[cfg(unix)]
        if info.nlink() != 1 {
            return Err(changed());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            // A read-only file can be renamed but cannot then be unlinked.
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            if info.permissions().readonly()
                || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            {
                return Err(changed());
            }
        }
        Ok(Self {
            len: info.len(),
            modified: info.modified()?,
            #[cfg(unix)]
            inode: (info.dev(), info.ino()),
            #[cfg(windows)]
            created: info.created()?,
        })
    }

    fn optional(path: &Path) -> StudioResult<Option<Self>> {
        match fs::symlink_metadata(path) {
            Ok(_) => Self::read(path).map(Some),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err.into()),
        }
    }
}

struct PublishedPicks {
    file: fs::File,
    expected: Picks,
}

impl PublishedPicks {
    fn undo(self, path: &Path) -> StudioResult<()> {
        // A reused name can inherit the previous file's creation time on
        // Windows. Compare with the handle we kept across publication, never
        // with the timestamps of the temporary name or just the new path.
        let published = Identity::from_metadata(self.file.metadata()?)?;
        if Identity::read(path)? != published
            || read_regular_file(path)? != self.expected.encode()?
        {
            return Err(changed());
        }
        drop(self.file);
        fs::remove_file(path)?;
        Ok(())
    }
}

struct Version<'a> {
    id: &'a str,
    path: PathBuf,
    digest: String,
    image: Identity,
    record: Identity,
}

impl Version<'_> {
    fn remove_index(&self, tx: &Connection) -> StudioResult<()> {
        // A partially saved group can already contain indexed versions. A
        // recovery must never republish a version the user just deleted.
        let path = db_path(&self.path)?;
        let busy: bool = tx.query_row(
            "SELECT EXISTS (
                SELECT 1 FROM queue_archive_samples WHERE archive_id=?1 OR target_path=?2
                UNION ALL
                SELECT 1 FROM queue_retouch r JOIN queue_items q ON q.id=r.item_id
                LEFT JOIN queue_archive_jobs j ON j.item_id=q.id
                WHERE (q.status IN ('Pending','Running','Paused') OR j.item_id IS NOT NULL)
                AND (json_extract(r.details_json,'$.draft.sourceId')=?1 OR
                    q.id=(SELECT group_id FROM retouch_history WHERE archive_id=?1))
             )",
            params![self.id, path],
            |row| row.get(0),
        )?;
        if busy {
            return Err(StudioError::Validation(
                "所选微调版本仍有关联的队列任务，请先完成或移除相关任务后再删除。".into(),
            ));
        }
        // Only this version's history row cascades. Descendants retain their
        // root, source and group identifiers. Receipts remain non-replayable.
        if tx.execute(
            "DELETE FROM archived_images WHERE id=?1 AND path=?2 AND png_sha256=?3
                AND EXISTS(SELECT 1 FROM retouch_history WHERE archive_id=?1)",
            params![self.id, path, self.digest],
        )? != 1
        {
            return Err(missing());
        }
        Ok(())
    }
}

/// Private, temporary names stay out of reindexing. Never let a failed
/// rollback drop the only copy or overwrite a newly occupied destination.
#[derive(Default)]
struct Staged {
    files: Vec<(PathBuf, TempPath, Identity)>,
    published: Option<PublishedPicks>,
}

impl Staged {
    fn stage(&mut self, dir: &Path, path: &Path, expected: &Identity) -> StudioResult<()> {
        check_dir(dir)?;
        if &Identity::read(path)? != expected {
            return Err(changed());
        }
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(changed)?;
        let mut hidden = tempfile::Builder::new()
            .prefix(&format!(".nai-delete-{name}-"))
            .tempfile_in(dir)?
            .into_temp_path();
        fs::rename(path, &hidden)?;
        hidden.disable_cleanup(true);
        let moved = Identity::read(&hidden);
        self.files.push((path.to_owned(), hidden, expected.clone()));
        if &moved? != expected {
            return Err(changed());
        }
        Ok(())
    }

    fn publish(
        &mut self,
        dir: &Path,
        picks: Picks,
        original: Option<&Identity>,
    ) -> StudioResult<()> {
        let path = dir.join(PICKS);
        // Close the writer before comparing file times. Keep a read-only
        // handle to the actual file in case the database commit fails.
        let tmp = picks.prepare(dir)?.into_temp_path();
        let file = fs::File::open(&tmp)?;
        if Identity::read(&tmp)? != Identity::from_metadata(file.metadata()?)? {
            return Err(changed());
        }
        if let Some(expected) = original {
            self.stage(dir, &path, expected)?;
        }
        tmp.persist_noclobber(&path).map_err(|err| err.error)?;
        self.published = Some(PublishedPicks {
            file,
            expected: picks,
        });
        Ok(())
    }

    fn restore(self, dir: &Path) -> StudioResult<()> {
        if self.files.is_empty() && self.published.is_none() {
            return Ok(());
        }
        check_dir(dir)?;
        let mut failed = false;
        if let Some(published) = self.published {
            failed |= published.undo(&dir.join(PICKS)).is_err();
        }
        for (original, hidden, verified) in self.files.into_iter().rev() {
            failed |= !Identity::read(&hidden).is_ok_and(|id| id == verified)
                || hidden.persist_noclobber(original).is_err();
        }
        sync_archive_dir(dir)?;
        if failed {
            return Err(StudioError::Validation(
                "微调目录发生冲突，已保留未能还原的临时文件。请先检查归档目录。".into(),
            ));
        }
        Ok(())
    }

    fn finish(self, dir: &Path) -> Option<String> {
        let mut failed = check_dir(dir).is_err();
        if !failed {
            for (_, hidden, verified) in self.files {
                failed |= !Identity::read(&hidden).is_ok_and(|id| id == verified)
                    || hidden.close().is_err();
            }
            failed |= sync_archive_dir(dir).is_err();
        }
        failed.then(|| "微调版本已从历史删除，部分临时文件未能清理。请检查归档目录权限。".into())
    }

    fn commit(
        &mut self,
        conn: &mut Connection,
        configured: &str,
        dir: &Path,
        versions: &[Version<'_>],
    ) -> StudioResult<()> {
        let tx = conn.transaction()?;
        // Read the persisted setting here, not the in-memory settings lock.
        // Updating the archive root takes that lock before the database.
        let current: String =
            tx.query_row("SELECT archive_dir FROM settings WHERE id=1", [], |r| {
                r.get(0)
            })?;
        if current != configured
            || (!current.trim().is_empty()
                && canonical_root(Path::new(&current))?.join(DIRECTORY) != dir)
        {
            return Err(StudioError::InvalidArchiveDirectory);
        }
        check_dir(dir)?;
        let pick_file = Identity::optional(&dir.join(PICKS))?;
        let old = Picks::read(dir)?;
        let mut picks = old.clone();
        for version in versions {
            version.remove_index(&tx)?;
            picks.remove(version.id);
        }
        picks.refresh(&tx, dir)?;
        for version in versions {
            self.stage(dir, &version.path, &version.image)?;
            self.stage(dir, &version.path.with_extension("json"), &version.record)?;
        }
        if picks != old {
            self.publish(dir, picks, pick_file.as_ref())?;
        }
        sync_archive_dir(dir)?;
        tx.commit()?;
        Ok(())
    }
}

impl StudioCore {
    /// An error leaves the selection intact. A warning means the deletion
    /// committed and the UI must still refresh both history and gallery.
    pub fn delete_retouch_versions(&self, ids: &[String]) -> StudioResult<Option<String>> {
        if ids.is_empty() {
            return Ok(None);
        }
        let configured = self.settings().archive_dir;
        let dir = self.effective_archive_dir()?.join(DIRECTORY);
        if !dir.try_exists()? {
            return Err(missing());
        }
        let ids: BTreeSet<_> = ids.iter().map(String::as_str).collect();
        let mut versions = Vec::with_capacity(ids.len());
        for id in ids {
            if !valid_id(id) {
                return Err(missing());
            }
            let path = target_path(&dir, id)?;
            // Take the identity before verifying bytes, but report a stale
            // or foreign ID from SQLite before any missing-file error.
            let image = Identity::read(&path);
            let record = Identity::read(&path.with_extension("json"));
            let digest = verify_for_deletion(self.db(), id, &path)?;
            versions.push(Version {
                id,
                image: image?,
                record: record?,
                path,
                digest,
            });
        }
        let staged = self.queue().with_submission_lock(|| {
            let mut conn = self.db().connection();
            let mut staged = Staged::default();
            if let Err(error) = staged.commit(&mut conn, &configured, &dir, &versions) {
                staged.restore(&dir)?;
                return Err(error);
            }
            Ok(staged)
        })?;
        Ok(staged.finish(&dir))
    }
}
