//! A retouch PNG may be a local composite with no generation chunks. Its
//! immutable sidecar, never alpha-channel metadata, is the recovery source.
use super::{check_dir, history_prefix, target_path, valid_id, visibility::Picks, DIRECTORY};
use crate::{
    archive::{self, db_path, publish_staged_file, read_regular_file},
    db::StudioDb,
    domain::{ArchivedImage, GenerationRecipe, ModelId, ResolvedPrompt},
    metadata::png_dimensions,
    retouch::{RetouchDraft, RetouchTool},
    vibe::image_sha256,
    StudioError, StudioResult,
};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{fs, io::ErrorKind, path::Path};

pub(crate) struct VersionInput<'a> {
    pub id: &'a str,
    pub path: &'a Path,
    pub png: &'a [u8],
    pub recipe: &'a GenerationRecipe,
    pub resolved: &'a ResolvedPrompt,
    pub model: ModelId,
    pub draft: &'a RetouchDraft,
    pub root_id: &'a str,
    pub group_id: &'a str,
    pub ordinal: u32,
    pub role: &'a str,
}

/// Filename and digest are equality keys only. Never use sidecar text to
/// construct a file path. A missing original does not invalidate a descendant.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Origin {
    filename: String,
    sha256: String,
}

fn origin(db: &StudioDb, root_id: &str) -> StudioResult<Option<Origin>> {
    let record: Option<(String, String)> = db
        .connection()
        .query_row(
            "SELECT path, png_sha256 FROM archived_images WHERE id=?1 AND png_sha256 IS NOT NULL",
            [root_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(record.and_then(|(path, sha256)| {
        Some(Origin {
            filename: Path::new(&path).file_name()?.to_str()?.to_owned(),
            sha256,
        })
    }))
}

/// Rebind a rescanned original to its surviving descendants only when
/// identity, filename, content and archive root agree unambiguously.
pub(crate) fn original_id(
    db: &StudioDb,
    root: &Path,
    path: &Path,
    digest: &str,
) -> StudioResult<Option<String>> {
    let Some(filename) = path.file_name().and_then(|s| s.to_str()) else {
        return Ok(None);
    };
    let conn = db.connection();
    let mut stmt = conn.prepare_cached(
        "SELECT DISTINCT h.root_id FROM retouch_history h JOIN archived_images a ON a.id=h.archive_id
         WHERE h.root_filename=?1 AND h.root_sha256=?2 AND a.path=?3 || a.id || '.png'
           AND NOT EXISTS(SELECT 1 FROM archived_images WHERE id=h.root_id)
           AND NOT EXISTS(SELECT 1 FROM queue_archive_samples WHERE archive_id=h.root_id)
         LIMIT 2",
    )?;
    let mut rows = stmt.query(params![filename, digest, history_prefix(root)?])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let id: String = row.get(0)?;
    Ok((valid_id(&id) && rows.next()?.is_none()).then_some(id))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    format: u8,
    id: String,
    png_sha256: String,
    root_id: String,
    origin: Option<Origin>,
    group_id: String,
    ordinal: u32,
    role: String,
    draft: RetouchDraft,
    model: ModelId,
    recipe: GenerationRecipe,
    resolved: ResolvedPrompt,
}

// At most 262,144 [offset,count] runs per channel. Leave additional room
// for the resolved strings, character placements and editable settings.
const MAX_RECORD_BYTES: u64 = 16 * 1024 * 1024;

fn invalid() -> StudioError {
    StudioError::Validation("微调记录与归档文件不匹配，未覆盖已有文件。".into())
}

impl Record {
    fn read(path: &Path) -> StudioResult<Option<(Self, Vec<u8>)>> {
        match fs::symlink_metadata(path) {
            Ok(info) if info.len() > MAX_RECORD_BYTES => return Err(invalid()),
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        let bytes = read_regular_file(path)?;
        let record = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        Ok(Some((record, bytes)))
    }

    fn from_input(
        db: &StudioDb,
        input: &VersionInput<'_>,
        path: &Path,
    ) -> StudioResult<(Self, Vec<u8>)> {
        // A retry can follow removal of the original. Retain the already
        // published binding. Check the sidecar *before* restoring a missing
        // PNG, even if the original database transaction was rolled back.
        let (origin, previous) = match Self::read(path)? {
            Some((previous, bytes)) => (previous.origin, Some(bytes)),
            None => (origin(db, input.root_id)?, None),
        };
        let mut recipe = input.recipe.clone();
        recipe.img2img = None;
        recipe.vibes.clear();
        recipe.precise_references.clear();
        recipe.snippet_ids.clear();
        let record = Self {
            format: 1,
            id: input.id.into(),
            png_sha256: image_sha256(input.png),
            root_id: input.root_id.into(),
            origin,
            group_id: input.group_id.into(),
            ordinal: input.ordinal,
            role: input.role.into(),
            draft: input.draft.clone(),
            model: input.model,
            recipe,
            resolved: input.resolved.clone(),
        };
        let bytes = serde_json::to_vec(&record).map_err(|_| StudioError::Database)?;
        if bytes.len() as u64 > MAX_RECORD_BYTES || previous.is_some_and(|old| old != bytes) {
            return Err(invalid());
        }
        Ok((record, bytes))
    }

    fn verify(&self, id: &str, png: &[u8], size: (u32, u32)) -> StudioResult<()> {
        if self.format != 1
            || self.id != id
            || self.id == self.root_id
            || self.id == self.draft.source_id
            || self.png_sha256 != image_sha256(png)
            || self.recipe.img2img.is_some()
            || !self.recipe.vibes.is_empty()
            || !self.recipe.precise_references.is_empty()
            || !self.recipe.snippet_ids.is_empty()
            || self.resolved.seed > i64::MAX as u64
            || [&self.root_id, &self.draft.source_id, &self.group_id]
                .iter()
                .any(|s| s.is_empty() || s.len() > 128)
            || self.role.len() > 256
            || self.role.chars().any(char::is_control)
        {
            return Err(invalid());
        }
        match (self.draft.tool, &self.draft.selection) {
            (RetouchTool::Inpaint | RetouchTool::Focus, Some(selection)) => {
                if (selection.width, selection.height) != size {
                    return Err(invalid());
                }
                crate::retouch_pixels::plan(selection, self.draft.tool == RetouchTool::Focus)?;
            }
            (RetouchTool::Inpaint | RetouchTool::Focus, None) | (_, Some(_)) => {
                return Err(invalid())
            }
            _ => {}
        }
        Ok(())
    }

    fn image(&self, path: &Path, (width, height): (u32, u32)) -> StudioResult<ArchivedImage> {
        let created_at = fs::metadata(path)?
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or_else(|| chrono::Utc::now().timestamp(), |d| d.as_secs() as i64);
        Ok(ArchivedImage {
            id: self.id.clone(),
            path: db_path(path)?.into(),
            model: self.model,
            model_hash: None,
            seed: self.resolved.seed,
            width,
            height,
            tags: archive::tags(&self.recipe, &self.resolved),
            starred: false,
            recipe: self.recipe.clone(),
            resolved: self.resolved.clone(),
            created_at,
        })
    }

    /// The normal image index and its visibility row must become observable
    /// together. A failed insert leaves both files and the staged job intact.
    fn insert(&self, db: &StudioDb, image: &ArchivedImage, in_gallery: bool) -> StudioResult<bool> {
        let draft = serde_json::to_string(&self.draft).map_err(|_| StudioError::Database)?;
        let row = archive::IndexRow::new(image, &self.png_sha256)?;
        let mut conn = db.connection();
        let tx = conn.transaction()?;
        if !row.insert(&tx, false)? {
            let identical: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM archived_images a JOIN retouch_history h ON h.archive_id=a.id
                 WHERE a.id=?1 AND a.path=?2 AND a.png_sha256=?3 AND h.group_id=?4
                   AND h.ordinal=?5 AND h.root_id=?6 AND h.draft_json=?7 AND h.role=?8)",
                params![self.id, image.path, self.png_sha256, self.group_id,
                    self.ordinal, self.root_id, draft, self.role],
                |row| row.get(0),
            )?;
            return if identical { Ok(false) } else { Err(invalid()) };
        }
        let inserted = tx.execute(
            "INSERT INTO retouch_history
             (archive_id, root_id, source_id, group_id, ordinal, role, draft_json, in_gallery,
              root_filename, root_sha256)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                self.id,
                self.root_id,
                self.draft.source_id,
                self.group_id,
                self.ordinal,
                self.role,
                draft,
                in_gallery,
                self.origin.as_ref().map(|o| &o.filename),
                self.origin.as_ref().map(|o| &o.sha256)
            ],
        )?;
        if inserted != 1 {
            return Err(StudioError::Database);
        }
        tx.commit()?;
        Ok(true)
    }
}

pub(crate) fn archive_version(
    db: &StudioDb,
    input: VersionInput<'_>,
) -> StudioResult<ArchivedImage> {
    // A sibling can already be indexed when another result fails. A later
    // retry may have preflighted a different directory, but must restore the
    // indexed sibling in place rather than publishing an orphan at a new path.
    let indexed: Option<(String, bool, Option<String>)> = db
        .connection()
        .query_row(
            "SELECT path, EXISTS(SELECT 1 FROM retouch_history WHERE archive_id=?1
            AND group_id=?2 AND ordinal=?3 AND root_id=?4 AND source_id=?5), png_sha256
         FROM archived_images WHERE id=?1",
            params![
                input.id,
                input.group_id,
                input.ordinal,
                input.root_id,
                input.draft.source_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let path = match &indexed {
        Some((_, false, _)) => return Err(invalid()),
        Some((path, true, _)) => Path::new(path),
        None => input.path,
    };
    let dir = path.parent().ok_or(StudioError::InvalidArchiveDirectory)?;
    if target_path(dir, input.id)? != path {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    let size = png_dimensions(input.png)?;
    let manifest = path.with_extension("json");
    let (record, bytes) = Record::from_input(db, &input, &manifest)?;
    if indexed
        .as_ref()
        .is_some_and(|(_, _, digest)| digest.as_ref() != Some(&record.png_sha256))
    {
        return Err(invalid());
    }
    publish_staged_file(dir, path, input.png)?;
    publish_staged_file(dir, &manifest, &bytes)?;
    let image = record.image(path, size)?;
    if record.insert(db, &image, false)? {
        Ok(image)
    } else {
        archive::indexed_image(db, input.id)
    }
}

pub(crate) fn reindex(db: &StudioDb, root: &Path) -> StudioResult<usize> {
    let dir = root.join(DIRECTORY);
    if check_dir(&dir).is_err() {
        return Ok(0);
    }
    let picks = Picks::read(&dir).unwrap_or_default();
    let mut count = 0;
    for file in fs::read_dir(&dir)? {
        let file = file?;
        let path = file.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        let Some(id) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| valid_id(s))
        else {
            continue;
        };
        let png_path = target_path(&dir, id)?;
        if db.connection().query_row(
            "SELECT EXISTS(SELECT 1 FROM archived_images WHERE id=?1 OR path=?2
                 UNION ALL SELECT 1 FROM queue_archive_samples WHERE archive_id=?1 OR target_path=?2)",
            params![id, db_path(&png_path)?],
            |row| row.get::<_, bool>(0),
        )? {
            continue;
        }
        let Ok(Some((record, _))) = Record::read(&path) else {
            continue;
        };
        let Ok(png) = read_regular_file(&png_path) else {
            continue;
        };
        let Ok(size) = png_dimensions(&png) else {
            continue;
        };
        if record.verify(id, &png, size).is_err() {
            continue;
        }
        let occupied: bool = db.connection().query_row(
            "SELECT EXISTS(SELECT 1 FROM retouch_history WHERE group_id=?1 AND ordinal=?2)",
            params![record.group_id, record.ordinal],
            |row| row.get(0),
        )?;
        if !occupied {
            let image = record.image(&png_path, size)?;
            count +=
                usize::from(record.insert(db, &image, picks.contains(id, &record.png_sha256))?);
        }
    }
    Ok(count)
}
