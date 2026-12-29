//! Each retouch result has a normal immutable archive ID and a separate,
//! durable lineage. The main gallery is a projection of explicit selections.
mod deletion;
mod records;
#[cfg(test)]
mod tests;
mod visibility;

pub(crate) use records::{archive_version, original_id, reindex, VersionInput};
pub(crate) use visibility::move_back;

use crate::{
    archive::{db_path, json_field, missing, sync_archive_dir, ArchiveSummary},
    retouch::RetouchDraft,
    StudioCore, StudioError, StudioResult,
};
use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use uuid::Uuid;

const DIRECTORY: &str = ".nai-retouch";

/// A user may select a symlink, or an existing symlink may be redirected
/// after selection. Validate both the spelling and its current target each
/// time. No ordinary gallery may be rooted inside the private history tree.
pub(crate) fn canonical_root(path: &Path) -> StudioResult<PathBuf> {
    let contains_history = |path: &Path| {
        path.components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(DIRECTORY))
    };
    let root = fs::canonicalize(path)?;
    if contains_history(path) || contains_history(&root) {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    Ok(root)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetouchVersion {
    pub image: ArchiveSummary,
    pub root_id: String,
    pub source_id: String,
    pub group_id: String,
    pub ordinal: u32,
    pub role: String,
    pub draft: RetouchDraft,
    pub in_gallery: bool,
}

impl RetouchVersion {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            image: ArchiveSummary::from_row(row, true)?,
            root_id: row.get("root_id")?,
            source_id: row.get("source_id")?,
            group_id: row.get("group_id")?,
            ordinal: row.get("ordinal")?,
            role: row.get("role")?,
            draft: json_field(row, "draft_json")?,
            in_gallery: row.get("in_gallery")?,
        })
    }
}

fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|u| u.simple().to_string() == id)
}

fn check_dir(dir: &Path) -> StudioResult<()> {
    if dir.file_name().is_none_or(|name| name != DIRECTORY)
        || !fs::symlink_metadata(dir)?.is_dir()
        || fs::canonicalize(dir)? != dir
    {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    Ok(())
}

/// Probe the actual subdirectory before making a paid request. Never create
/// missing parents on a disconnected external volume, nor follow a redirect.
pub(crate) fn history_dir(root: &Path) -> StudioResult<PathBuf> {
    if canonical_root(root)? != root {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    let dir = root.join(DIRECTORY);
    let mut builder = fs::DirBuilder::new();
    builder.recursive(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(&dir) {
        Ok(()) => sync_archive_dir(root)?,
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.into()),
    }
    check_dir(&dir)?;
    tempfile::NamedTempFile::new_in(&dir)?.close()?;
    Ok(dir)
}

pub(crate) fn target_path(dir: &Path, id: &str) -> StudioResult<PathBuf> {
    if !valid_id(id) {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    check_dir(dir)?;
    Ok(dir.join(format!("{id}.png")))
}

pub(crate) fn history_prefix(root: &Path) -> StudioResult<String> {
    let path = root.join(DIRECTORY);
    Ok(format!("{}{}", db_path(&path)?, std::path::MAIN_SEPARATOR))
}

/// Only registered versions can access this one private child directory. A
/// normal archive entry keeps the original, single-directory boundary.
pub(crate) fn in_scope(root: &Path, path: &Path, id: &str, is_retouch: bool) -> bool {
    if is_retouch {
        let dir = root.join(DIRECTORY);
        valid_id(id) && path == dir.join(format!("{id}.png")) && check_dir(&dir).is_ok()
    } else {
        path.parent() == Some(root)
    }
}

const LOOKUP: &str = "SELECT id, path, model, model_hash, seed, width, height, starred, tags_json,
            resolved_json, created_at, root_id, source_id, group_id, ordinal, role,
            draft_json, in_gallery
     FROM archived_images a JOIN retouch_history h ON h.archive_id=a.id WHERE a.id=?1";

impl StudioCore {
    pub fn retouch_source(&self, id: &str) -> StudioResult<ArchiveSummary> {
        self.require_current_archive(id)?;
        let summary = self
            .db()
            .connection()
            .query_row(
                "SELECT id, path, model, model_hash, seed, width, height, starred, tags_json,
                    resolved_json, created_at,
                    EXISTS (SELECT 1 FROM retouch_history WHERE archive_id=?1) AS is_retouch
             FROM archived_images WHERE id=?1",
                [id],
                |row| ArchiveSummary::from_row(row, row.get("is_retouch")?),
            )
            .optional()?
            .ok_or_else(missing)?;
        if !fs::symlink_metadata(&summary.path).is_ok_and(|m| m.is_file()) {
            return Err(missing());
        }
        Ok(summary)
    }

    pub fn retouch_version(&self, id: &str) -> StudioResult<Option<RetouchVersion>> {
        self.require_current_archive(id)?;
        Ok(self
            .db()
            .connection()
            .query_row(LOOKUP, [id], RetouchVersion::from_row)
            .optional()?)
    }

    pub fn retouch_history(
        &self,
        root_id: Option<&str>,
        limit: usize,
        offset: usize,
    ) -> StudioResult<Vec<RetouchVersion>> {
        let root = self.effective_archive_dir()?;
        let dir = root.join(DIRECTORY);
        if !dir.try_exists()? || limit == 0 {
            return Ok(Vec::new());
        }
        check_dir(&dir)?;
        let mut result = Vec::with_capacity(limit.min(100));
        // Keep siblings together, even if they were saved in different seconds
        // after local recovery. Only snapshot IDs under the database lock.
        // Scanning a disconnected or slow volume must not block paid staging.
        let ids = {
            let conn = self.db().connection();
            let mut stmt = conn.prepare_cached(
                "SELECT a.id FROM archived_images a JOIN retouch_history h ON h.archive_id=a.id
                 WHERE (?1 IS NULL OR h.root_id=?1) AND a.path=?2 || a.id || '.png'
                 ORDER BY MAX(a.created_at) OVER (PARTITION BY h.group_id) DESC,
                          MAX(h.rowid) OVER (PARTITION BY h.group_id) DESC, h.ordinal",
            )?;
            let rows = stmt.query_map(params![root_id, history_prefix(&root)?], |row| {
                row.get::<_, String>(0)
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut skip = offset;
        for id in ids {
            if !valid_id(&id)
                || !fs::symlink_metadata(dir.join(format!("{id}.png"))).is_ok_and(|m| m.is_file())
            {
                continue;
            }
            if skip != 0 {
                skip -= 1;
                continue;
            }
            let version = self
                .db()
                .connection()
                .prepare_cached(LOOKUP)?
                .query_row([id], RetouchVersion::from_row)
                .optional()?;
            // A concurrent confirmed deletion can retire a snapshotted ID.
            let Some(version) = version else { continue };
            result.push(version);
            if result.len() == limit.min(100) {
                break;
            }
        }
        Ok(result)
    }

    pub fn set_retouch_gallery(&self, ids: &[String], in_gallery: bool) -> StudioResult<()> {
        let root = self.effective_archive_dir()?;
        visibility::set(self.db(), &root.join(DIRECTORY), ids, in_gallery)
    }
}
