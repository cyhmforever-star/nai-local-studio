//! SQLite is authoritative. One directory-local recovery file lets a fresh
//! index restore the exact picks, including selections from multiple groups.
use super::{check_dir, history_prefix, target_path, valid_id};
use crate::{
    archive::{db_path, missing, read_indexed_png, read_regular_file, sync_archive_dir},
    db::StudioDb,
    StudioError, StudioResult,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::{ErrorKind, Write},
    path::Path,
};

const PICKS: &str = "gallery.json";
const MAX_PICK_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Picks {
    selected: BTreeMap<String, String>,
}

impl Picks {
    pub(super) fn contains(&self, id: &str, digest: &str) -> bool {
        self.selected.get(id).is_some_and(|d| d == digest)
    }

    pub(super) fn read(dir: &Path) -> StudioResult<Self> {
        let path = dir.join(PICKS);
        let invalid = || {
            StudioError::Validation(
                "微调历史中的 gallery.json 格式无效。请先将冲突文件移出该目录，再调整主图库展示。"
                    .into(),
            )
        };
        match fs::symlink_metadata(&path) {
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Self::default()),
            Err(err) => return Err(err.into()),
            Ok(file) if file.len() > MAX_PICK_BYTES as u64 => return Err(invalid()),
            Ok(_) => {}
        }
        let picks: Self =
            serde_json::from_slice(&read_regular_file(&path)?).map_err(|_| invalid())?;
        if picks.selected.iter().any(|(id, digest)| {
            !valid_id(id) || digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit())
        }) {
            return Err(invalid());
        }
        Ok(picks)
    }

    fn write(&self, dir: &Path) -> StudioResult<()> {
        check_dir(dir)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        let bytes = serde_json::to_vec(self).map_err(|_| StudioError::Database)?;
        if bytes.len() > MAX_PICK_BYTES {
            return Err(StudioError::Validation(
                "本目录的微调展示记录已达容量上限。".into(),
            ));
        }
        tmp.write_all(&bytes)?;
        tmp.as_file().sync_all()?;
        tmp.persist(dir.join(PICKS)).map_err(|e| e.error)?;
        sync_archive_dir(dir)
    }
}

pub(super) fn set(db: &StudioDb, dir: &Path, ids: &[String], in_gallery: bool) -> StudioResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    check_dir(dir)?;
    // Verify every newly chosen image outside the transaction. A stale
    // selection after switching folders must not even read a foreign image.
    if in_gallery {
        for id in ids {
            let path = target_path(dir, id)?;
            if !db.connection().query_row(
                "SELECT EXISTS (SELECT 1 FROM archived_images a JOIN retouch_history h
                    ON a.id=h.archive_id WHERE a.id=?1 AND a.path=?2)",
                params![id, db_path(&path)?],
                |row| row.get::<_, bool>(0),
            )? {
                return Err(missing());
            }
            read_indexed_png(db, id)?;
        }
    }

    let mut conn = db.connection();
    let tx = conn.transaction()?;
    let old = Picks::read(dir)?;
    let mut picks = Picks {
        selected: old.selected.clone(),
    };
    for id in ids {
        let path = target_path(dir, id)?;
        let changed = tx.execute(
            "UPDATE retouch_history SET in_gallery=?3
             WHERE archive_id=?1 AND EXISTS (SELECT 1 FROM archived_images WHERE id=?1 AND path=?2)",
            params![id, db_path(&path)?, in_gallery],
        )?;
        if changed != 1 {
            return Err(missing());
        }
    }
    // Rebuild known choices from SQLite, even if the recovery file was lost
    // or stale. Leave choices for not-yet-rescanned images undisturbed.
    {
        let root = dir.parent().ok_or(StudioError::InvalidArchiveDirectory)?;
        let mut stmt = tx.prepare(
            "SELECT a.id, a.png_sha256, h.in_gallery FROM archived_images a
             JOIN retouch_history h ON h.archive_id=a.id WHERE a.path=?1 || a.id || '.png'",
        )?;
        let mut rows = stmt.query([history_prefix(root)?])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            if row.get::<_, bool>(2)? {
                picks.selected.insert(id, row.get(1)?);
            } else {
                picks.selected.remove(&id);
            }
        }
    }
    if old.selected != picks.selected {
        if let Err(err) = picks.write(dir).and_then(|()| Ok(tx.commit()?)) {
            // The transaction rolls back on error. Revert a published recovery
            // file too if SQLite could not durably commit the selection.
            let _ = old.write(dir);
            return Err(err);
        }
    } else {
        tx.commit()?;
    }
    Ok(())
}

pub(crate) fn move_back(db: &StudioDb, id: &str, path: &Path) -> StudioResult<()> {
    let dir = path.parent().ok_or(StudioError::InvalidArchiveDirectory)?;
    set(db, dir, &[id.to_owned()], false)
}
