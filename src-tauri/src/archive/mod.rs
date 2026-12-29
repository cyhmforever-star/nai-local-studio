//! Verbatim PNG persistence and a rebuildable, searchable SQLite gallery.
mod preview;
use crate::{
    db::StudioDb,
    domain::{ArchivedImage, GenerationRecipe, ModelId, ResolvedPrompt, VibeItem},
    metadata::{png_dimensions, png_model_hash, read_record, source_model_hash},
    vibe::{
        attach_cached_vibe_encodings, encoding_vibe, image_sha256, matching_encoding, params_key,
    },
    StudioError, StudioResult,
};
use chrono::Local;
use indexmap::IndexSet;
pub use preview::{ArchiveDetails, ArchiveSummary};
use rusqlite::{params, params_from_iter, types::Value, OptionalExtension, Row};
use serde::de::DeserializeOwned;
use std::{
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

fn model_short(model: ModelId) -> &'static str {
    match model {
        ModelId::V5Full => "v5full",
        ModelId::V5FullMedium => "v5medium",
        ModelId::V5Curated => "v5curated",
        ModelId::V45Full => "v45full",
        ModelId::V45Curated => "v45curated",
    }
}

fn clean_tag(mut text: &str) -> String {
    loop {
        let trimmed = text.trim_matches(|c: char| c.is_whitespace() || "{}[]".contains(c));
        let unweighted = match trimmed.split_once("::") {
            Some((weight, body)) if weight.trim().parse::<f64>().is_ok() => body,
            _ => trimmed,
        };
        let next = unweighted
            .trim_end_matches("::")
            .trim_matches(|c: char| c.is_whitespace() || "{}[]".contains(c));
        if next.len() == text.len() {
            return next.to_lowercase();
        }
        text = next;
    }
}

fn without_auto_text(prompt: &str) -> &str {
    match prompt.find("teXt:") {
        Some(idx)
            if idx == 0
                || prompt[..idx]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_whitespace() || ",.:[]{}、。".contains(c)) =>
        {
            prompt[..idx].trim_end_matches(|c: char| c.is_whitespace() || c == ',')
        }
        _ => prompt,
    }
}

pub(crate) fn tags(recipe: &GenerationRecipe, resolved: &ResolvedPrompt) -> Vec<String> {
    let characters = if resolved.characters.is_empty() {
        &recipe.characters
    } else {
        &resolved.characters
    };
    let base = if resolved.prompt.is_empty() {
        &recipe.prompt
    } else {
        &resolved.prompt
    };
    std::iter::once(without_auto_text(base))
        .chain(
            characters
                .iter()
                .filter(|c| c.enabled)
                .map(|c| without_auto_text(&c.prompt)),
        )
        .flat_map(|prompt| prompt.split(','))
        .map(clean_tag)
        .filter(|tag| !tag.is_empty())
        .collect::<IndexSet<_>>()
        .into_iter()
        .collect()
}

pub(crate) fn db_path(path: &Path) -> StudioResult<&str> {
    path.to_str().ok_or(StudioError::InvalidArchiveDirectory)
}

/// Serializing an ordinary recipe can include multiple large source images.
/// Finish that work before taking the database lock or starting a transaction.
pub(crate) struct IndexRow<'a> {
    image: &'a ArchivedImage,
    digest: &'a str,
    tags: String,
    recipe: String,
    resolved: String,
}

impl<'a> IndexRow<'a> {
    pub(crate) fn new(image: &'a ArchivedImage, digest: &'a str) -> StudioResult<Self> {
        Ok(Self {
            image,
            digest,
            tags: serde_json::to_string(&image.tags).map_err(|_| StudioError::Database)?,
            recipe: serde_json::to_string(&image.recipe).map_err(|_| StudioError::Database)?,
            resolved: serde_json::to_string(&image.resolved).map_err(|_| StudioError::Database)?,
        })
    }

    pub(crate) fn insert(
        &self,
        conn: &rusqlite::Connection,
        reindexed: bool,
    ) -> StudioResult<bool> {
        let image = self.image;
        let written = conn.execute(
            "INSERT INTO archived_images
                (id, path, model, model_hash, seed, width, height, tags_json, starred, recipe_json,
                 resolved_json, created_at, png_sha256, reindexed)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14) ON CONFLICT(path) DO NOTHING",
            params![
                image.id,
                image.path,
                image.model.as_str(),
                image.model_hash,
                image.seed,
                image.width,
                image.height,
                self.tags,
                image.starred,
                self.recipe,
                self.resolved,
                image.created_at,
                self.digest,
                reindexed
            ],
        )?;
        Ok(written == 1)
    }
}

/// A reverse import can fill absent settings with editable defaults. Keep the
/// assistant from presenting those as known generation parameters.
pub(crate) fn was_reindexed(db: &StudioDb, id: &str) -> StudioResult<Option<bool>> {
    db.connection()
        .query_row(
            "SELECT reindexed FROM archived_images WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(missing)
}

pub fn archive_generated_png(
    db: &StudioDb,
    archive_dir: &Path,
    png_bytes: &[u8],
    recipe: &GenerationRecipe,
    resolved: &ResolvedPrompt,
    model_hash: Option<&str>,
) -> StudioResult<ArchivedImage> {
    if archive_dir.as_os_str().is_empty() {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    fs::create_dir_all(archive_dir)?;
    let dir = crate::retouch_history::canonical_root(archive_dir)?;
    archive_png_as(
        db,
        dir.as_path(),
        png_bytes,
        recipe,
        resolved,
        recipe.model,
        model_hash,
    )
}

pub(crate) enum ArchiveDestination<'a> {
    Directory(&'a Path),
    Staged { id: &'a str, path: &'a Path },
}

impl<'a> From<&'a Path> for ArchiveDestination<'a> {
    fn from(dir: &'a Path) -> Self {
        Self::Directory(dir)
    }
}

pub(crate) fn queued_png_path(dir: &Path, id: &str, model: ModelId, seed: u64) -> PathBuf {
    dir.join(format!(
        "NAI_{}_{}_{}_{}.png",
        Local::now().format("%Y%m%d_%H%M%S"),
        model_short(model),
        seed,
        id,
    ))
}

fn write_new_png(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = File::create_new(path)?;
    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(())
}

pub(crate) fn sync_archive_dir(dir: &Path) -> StudioResult<()> {
    #[cfg(unix)]
    match File::open(dir)?.sync_all() {
        Ok(()) => {}
        // The file itself was synced; not every mounted filesystem supports
        // syncing its directory entries.
        Err(err) if matches!(err.kind(), ErrorKind::Unsupported | ErrorKind::InvalidInput) => {}
        Err(err) => return Err(err.into()),
    }
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

pub(crate) fn publish_staged_file(dir: &Path, path: &Path, bytes: &[u8]) -> StudioResult<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => {} // A prior retry already published it, or the path is occupied.
        Err(err) if err.kind() == ErrorKind::NotFound => {
            let temp = dir.join(format!(".nai-output-{}", Uuid::new_v4().simple()));
            write_new_png(&temp, bytes)?;
            // Atomic, no-clobber publication when the destination filesystem
            // supports links. Keep the SQLite copy until indexing is complete.
            let result = fs::hard_link(&temp, path);
            let _ = fs::remove_file(temp);
            let result = match result {
                // Some external/network filesystems report link support as a
                // permission error. The fallback still never overwrites a file.
                Err(err) if err.kind() != ErrorKind::AlreadyExists => write_new_png(path, bytes),
                result => result,
            };
            match result {
                Ok(()) => return sync_archive_dir(dir),
                Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err.into()),
            }
        }
        Err(err) => return Err(err.into()),
    }
    if read_regular_file(path)? != bytes {
        return Err(StudioError::Validation(
            "归档路径已被不同的文件占用；请将冲突文件移出归档目录后重试。".into(),
        ));
    }
    sync_archive_dir(dir)
}

fn staged_index(
    conn: &rusqlite::Connection,
    id: &str,
    bytes: &[u8],
) -> StudioResult<Option<(String, bool)>> {
    let indexed: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT path, png_sha256 FROM archived_images WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((path, digest)) = indexed else {
        return Ok(None);
    };
    if digest.as_deref() != Some(image_sha256(bytes).as_str()) {
        return Err(changed_file());
    }
    let present = match fs::symlink_metadata(&path) {
        Ok(_) if read_regular_file(Path::new(&path))? == bytes => true,
        Ok(_) => {
            return Err(StudioError::Validation(
                "本地 PNG 与暂存原件不符；未覆盖现有文件。请将冲突文件移出归档目录后重试。".into(),
            ))
        }
        Err(err) if err.kind() == ErrorKind::NotFound => false,
        Err(err) => return Err(err.into()),
    };
    Ok(Some((path, present)))
}

pub(crate) fn staged_png_is_present(conn: &rusqlite::Connection, id: &str, bytes: &[u8]) -> bool {
    matches!(staged_index(conn, id, bytes), Ok(Some((_, true))))
}

pub(crate) fn restore_staged_png(
    db: &StudioDb,
    id: &str,
    bytes: &[u8],
) -> StudioResult<Option<ArchivedImage>> {
    let indexed = staged_index(&db.connection(), id, bytes)?;
    let Some((path, present)) = indexed else {
        return Ok(None);
    };
    if !present {
        // Restore at the indexed path without changing the ID, metadata or
        // star state. Do not follow redirected parents or overwrite anything.
        let path = Path::new(&path);
        let dir = path.parent().ok_or(StudioError::InvalidArchiveDirectory)?;
        if fs::canonicalize(dir)? != dir {
            return Err(StudioError::InvalidArchiveDirectory);
        }
        publish_staged_file(dir, path, bytes)?;
    }
    indexed_image(db, id).map(Some)
}

/// Keep the authored recipe editable while indexing the exact model sent.
/// A disappearing preflighted directory must not be recreated after a POST.
pub(crate) fn archive_png_as<'a>(
    db: &StudioDb,
    destination: impl Into<ArchiveDestination<'a>>,
    png_bytes: &[u8],
    recipe: &GenerationRecipe,
    resolved: &ResolvedPrompt,
    model: ModelId,
    model_hash: Option<&str>,
) -> StudioResult<ArchivedImage> {
    let (width, height) = png_dimensions(png_bytes)?;
    let destination = destination.into();
    let dir = match destination {
        ArchiveDestination::Directory(dir) => dir,
        ArchiveDestination::Staged { id, path } => {
            if let Some(image) = restore_staged_png(db, id, png_bytes)? {
                return Ok(image);
            }
            path.parent().ok_or(StudioError::InvalidArchiveDirectory)?
        }
    };
    if fs::canonicalize(dir)? != dir {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    db_path(dir)?;
    let now = Local::now();
    let (id, path) = match destination {
        ArchiveDestination::Staged { id, path } => {
            db_path(path)?;
            publish_staged_file(dir, path, png_bytes)?;
            (id.to_owned(), path.to_owned())
        }
        ArchiveDestination::Directory(dir) => loop {
            let id = Uuid::new_v4().simple().to_string();
            let path = queued_png_path(dir, &id[..12], model, resolved.seed);
            match write_new_png(&path, png_bytes) {
                Ok(()) => break (id, path),
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        },
    };
    // Preserve the wire bytes; only the private index gets the editable recipe.
    let mut archived_recipe = recipe.clone();
    if has_archive_vibes(model, recipe, resolved) {
        for vibe in archived_recipe.vibes.iter_mut().filter(|v| v.enabled) {
            attach_cached_vibe_encodings(db, vibe)?;
        }
    }
    let image = ArchivedImage {
        id,
        path: db_path(&path)?.into(),
        model,
        model_hash: png_model_hash(png_bytes).or_else(|| model_hash.map(str::to_owned)),
        seed: resolved.seed,
        width,
        height,
        tags: tags(recipe, resolved),
        starred: false,
        recipe: archived_recipe,
        resolved: resolved.clone(),
        created_at: now.timestamp(),
    };
    let digest = image_sha256(png_bytes);
    if !IndexRow::new(&image, &digest)?.insert(&db.connection(), false)? {
        return Err(StudioError::Database);
    }
    Ok(image)
}

fn has_archive_vibes(model: ModelId, recipe: &GenerationRecipe, resolved: &ResolvedPrompt) -> bool {
    if model.is_v5() || recipe.precise_references.iter().any(|r| r.enabled) {
        return false;
    }
    // A local XY sheet is not a generation with the sweep's base Vibes.
    let grid = if recipe.prompt.trim().is_empty() {
        resolved.prompt == "xy-grid"
    } else {
        resolved.prompt.strip_prefix("xy-grid, ") == Some(recipe.prompt.trim())
    };
    !grid && recipe.vibes.iter().any(|v| v.enabled)
}

pub(crate) fn archived_vibe_export_items(
    db: &StudioDb,
    id: &str,
) -> StudioResult<Option<(ModelId, Vec<VibeItem>)>> {
    export_items(db, indexed_image(db, id)?)
}

pub(crate) fn indexed_image(db: &StudioDb, id: &str) -> StudioResult<ArchivedImage> {
    db.connection()
        .query_row("SELECT * FROM archived_images WHERE id=?1", [id], from_row)
        .optional()?
        .ok_or_else(missing)
}

fn export_items(
    db: &StudioDb,
    archived: ArchivedImage,
) -> StudioResult<Option<(ModelId, Vec<VibeItem>)>> {
    let model = archived.model;
    if !has_archive_vibes(model, &archived.recipe, &archived.resolved) {
        return Ok(None);
    }
    let mut items = Vec::new();
    for mut vibe in archived.recipe.vibes.into_iter().filter(|v| v.enabled) {
        let portable = params_key(vibe.information_extracted, vibe.mask.as_deref());
        if matching_encoding(&vibe, model, &portable).is_none() {
            // An image archived before recipes carried cache data can still
            // use its exact local encoding if present.
            attach_cached_vibe_encodings(db, &mut vibe)?;
        }
        let Some(entry) = matching_encoding(&vibe, model, &portable) else {
            return Ok(None); // refuse a silently incomplete share copy
        };
        let Ok(item) = encoding_vibe(
            vibe.name.clone(),
            model,
            &entry.encoding,
            vibe.information_extracted,
            vibe.strength,
        ) else {
            return Ok(None);
        };
        items.push(item);
    }
    Ok(Some((model, items)))
}

pub(crate) fn json_field<T: DeserializeOwned>(row: &Row<'_>, column: &str) -> rusqlite::Result<T> {
    let value = row.get_ref(column)?.as_str()?;
    serde_json::from_str(value).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            row.as_ref().column_index(column).unwrap_or(0),
            rusqlite::types::Type::Text,
            Box::new(e),
        )
    })
}

fn from_row(row: &Row<'_>) -> rusqlite::Result<ArchivedImage> {
    let recipe: GenerationRecipe = json_field(row, "recipe_json")?;
    Ok(ArchiveSummary::from_row(row, false)?.with_recipe(recipe))
}

pub(crate) fn missing() -> StudioError {
    StudioError::NotFound("Archived image".into())
}

/// Use equality predicates on the existing model, star and seed indexes.
/// Page lightweight paths first so missing files do not consume gallery slots
/// or force deserialization of potentially large recipe images.
pub fn query_archived_images(
    db: &StudioDb,
    search_query: Option<&str>,
    tag: Option<&str>,
    model: Option<ModelId>,
    starred_only: bool,
    limit: usize,
    offset: usize,
) -> StudioResult<Vec<ArchivedImage>> {
    let query = ArchiveQuery {
        search_query,
        tag,
        model,
        starred_only,
        limit,
        offset,
    };
    full_page(db, None, query)
}

pub(crate) struct ArchiveQuery<'a> {
    pub search_query: Option<&'a str>,
    pub tag: Option<&'a str>,
    pub model: Option<ModelId>,
    pub starred_only: bool,
    pub limit: usize,
    pub offset: usize,
}

pub(crate) fn full_page(
    db: &StudioDb,
    dir: Option<&Path>,
    query: ArchiveQuery<'_>,
) -> StudioResult<Vec<ArchivedImage>> {
    let rows = summary_page(db, dir, query)?;
    rows.into_iter()
        .map(|row| {
            let recipe = preview::indexed_recipe(db, &row.id)?;
            Ok(row.with_recipe(recipe))
        })
        .collect()
}

fn summary_page(
    db: &StudioDb,
    dir: Option<&Path>,
    query: ArchiveQuery<'_>,
) -> StudioResult<Vec<ArchiveSummary>> {
    let ArchiveQuery {
        search_query,
        tag,
        model,
        starred_only,
        limit,
        offset,
    } = query;
    let mut sql = String::from(
        "SELECT id, path, model, model_hash, seed, width, height, starred, tags_json,
                resolved_json, created_at, h.archive_id IS NOT NULL AS is_retouch
         FROM archived_images AS a LEFT JOIN retouch_history AS h ON a.id=h.archive_id
         WHERE (h.archive_id IS NULL OR h.in_gallery=1)",
    );
    let mut args: Vec<Value> = Vec::new();
    // Paths in the index are canonical. Use a literal prefix and exactly one
    // path component, so e.g. %, _, sibling folders and nested roots stay isolated.
    if let Some(dir) = dir {
        let sep = std::path::MAIN_SEPARATOR;
        let prefix = format!("{}{sep}", db_path(dir)?.trim_end_matches(sep));
        sql.push_str(
            " AND ((h.archive_id IS NULL AND substr(path,1,length(?1))=?1 AND instr(substr(path,length(?1)+1),?2)=0)
                OR (h.in_gallery=1 AND path=?3 || a.id || '.png'))",
        );
        args.push(prefix.into());
        args.push(sep.to_string().into());
        args.push(crate::retouch_history::history_prefix(dir)?.into());
    }
    if let Some(model) = model {
        sql.push_str(" AND model=?");
        args.push(model.as_str().to_owned().into());
    }
    if starred_only {
        sql.push_str(" AND starred=1");
    }
    if let Some(tag) = tag.map(clean_tag).filter(|s| !s.is_empty()) {
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value=? COLLATE NOCASE)",
        );
        args.push(tag.into());
    }
    if let Some(text) = search_query.map(str::trim).filter(|s| !s.is_empty()) {
        const TEXT_PRED: &str =
            "instr(lower(tags_json),?) OR instr(lower(path),?) OR instr(lower(model),?)
            OR instr(lower(coalesce(model_hash,'')),?)
            OR instr(lower(coalesce(json_extract(recipe_json,'$.prompt'),'')),?)
            OR instr(lower(coalesce(json_extract(resolved_json,'$.prompt'),'')),?)
            OR instr(lower(coalesce(json_extract(recipe_json,'$.negativePrompt'),'')),?)
            OR instr(lower(coalesce(json_extract(resolved_json,'$.negativePrompt'),'')),?)";
        if let Ok(seed) = text.parse::<i64>() {
            sql.push_str(&format!(" AND (seed=? OR {TEXT_PRED})"));
            args.push(seed.into());
        } else {
            sql.push_str(&format!(" AND ({TEXT_PRED})"));
        }
        args.extend(std::iter::repeat_n(Value::Text(text.to_lowercase()), 8));
    }
    const PAGE: usize = 128;
    sql.push_str(" ORDER BY created_at DESC, a.rowid DESC LIMIT ? OFFSET ?");
    let page_size = limit.clamp(1, PAGE);
    args.push((page_size as i64).into());
    let mut scanned = 0;
    let mut skip = offset;
    let mut result = Vec::new();
    while result.len() < limit {
        args.push(Value::Integer(scanned));
        let paths = {
            let conn = db.connection();
            let mut stmt = conn.prepare_cached(&sql)?;
            let rows = stmt.query_map(params_from_iter(&args), |row| {
                ArchiveSummary::from_row(row, row.get("is_retouch")?)
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        args.pop();
        let count = paths.len();
        scanned += count as i64;
        for image in paths {
            let path = Path::new(&image.path);
            if dir.is_some_and(|root| {
                !crate::retouch_history::in_scope(root, path, &image.id, image.is_retouch)
            }) || !fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
            {
                continue;
            }
            if skip > 0 {
                skip -= 1;
                continue;
            }
            result.push(image);
            if result.len() == limit {
                break;
            }
        }
        if count < page_size {
            break;
        }
    }
    Ok(result)
}

pub fn set_archived_image_starred(
    db: &StudioDb,
    id: &str,
    starred: bool,
) -> StudioResult<ArchivedImage> {
    db.connection()
        .query_row(
            "UPDATE archived_images SET starred=?1 WHERE id=?2 RETURNING *",
            params![starred, id],
            from_row,
        )
        .optional()?
        .ok_or_else(missing)
}

fn changed_file() -> StudioError {
    StudioError::Validation("本地 PNG 与索引不符，已保留原文件。请仅移出索引后重新扫描。".into())
}

// Bound reads even if an externally edited file grows after the metadata check.
pub(crate) fn read_regular_file(path: &Path) -> StudioResult<Vec<u8>> {
    const MAX_BYTES: u64 = 128 * 1024 * 1024;
    let info = fs::symlink_metadata(path)?;
    if !info.is_file() || info.len() > MAX_BYTES || fs::canonicalize(path)? != path {
        return Err(changed_file());
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    File::open(path)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(changed_file());
    }
    Ok(bytes)
}

struct IndexedPng {
    path: String,
    digest: Option<String>,
    dimensions: (u32, u32),
    is_retouch: bool,
}

impl IndexedPng {
    fn get(db: &StudioDb, id: &str) -> StudioResult<Self> {
        Self::get_with_connection(&db.connection(), id)
    }

    fn get_with_connection(conn: &rusqlite::Connection, id: &str) -> StudioResult<Self> {
        conn.query_row(
            "SELECT path, png_sha256, width, height,
                    EXISTS(SELECT 1 FROM retouch_history WHERE archive_id=?1)
             FROM archived_images WHERE id=?1",
            [id],
            |row| {
                Ok(Self {
                    path: row.get(0)?,
                    digest: row.get(1)?,
                    dimensions: (row.get(2)?, row.get(3)?),
                    is_retouch: row.get(4)?,
                })
            },
        )
        .optional()?
        .ok_or_else(missing)
    }

    fn read(&self) -> StudioResult<Vec<u8>> {
        let bytes = read_regular_file(Path::new(&self.path))?;
        if png_dimensions(&bytes)? != self.dimensions
            || self
                .digest
                .as_ref()
                .is_some_and(|expected| *expected != image_sha256(&bytes))
        {
            return Err(changed_file());
        }
        Ok(bytes)
    }
}

pub(crate) fn read_indexed_png(db: &StudioDb, id: &str) -> StudioResult<Vec<u8>> {
    let png = IndexedPng::get(db, id)?;
    let bytes = png.read()?;
    if png.digest.is_none() {
        // Legacy rows have no fingerprint. Bind once; a competing preview of
        // different bytes must not silently replace that binding.
        let digest = image_sha256(&bytes);
        if db.connection().execute(
            "UPDATE archived_images SET png_sha256=?1 WHERE id=?2 AND path=?3
             AND (png_sha256 IS NULL OR png_sha256=?1)",
            params![digest, id, png.path],
        )? != 1
        {
            return Err(changed_file());
        }
    }
    Ok(bytes)
}

pub fn delete_archived_image_record(
    db: &StudioDb,
    id: &str,
    delete_file: bool,
) -> StudioResult<()> {
    // Keep the check and deletion under the same lock as the worker's cell
    // commit. A sample can already be indexed before its cell link is written.
    let conn = db.connection();
    let indexed = IndexedPng::get_with_connection(&conn, id)?;
    if indexed.is_retouch {
        if delete_file {
            return Err(StudioError::Validation(
                "微调版本保存在微调历史里，请选择「移回微调历史」以从主图库移除。".into(),
            ));
        }
        drop(conn);
        return crate::retouch_history::move_back(db, id, Path::new(&indexed.path));
    }
    let in_use: bool = conn.query_row(
        "SELECT EXISTS (
           SELECT 1 FROM xy_sweeps AS sweep, json_each(sweep.sweep_json, '$.cells') AS cell
           WHERE json_extract(sweep.sweep_json, '$.grid_archive_id') IS NULL AND (
               json_extract(cell.value, '$.archived_image_id') = ?1 OR EXISTS (
                   SELECT 1 FROM queue_archive_samples AS sample WHERE sample.archive_id=?1
                   AND sample.item_id=json_extract(cell.value, '$.item_id')
               ) OR EXISTS (
                   SELECT 1 FROM queue_items AS item, json_each(item.item_json, '$.archivedImageIds') AS image
                   WHERE image.value=?1 AND item.id=json_extract(cell.value, '$.item_id')
               )
           )
         )",
        [id],
        |row| row.get(0),
    )?;
    if in_use {
        return Err(StudioError::Validation(
            "此图片正在用于 XY 拼图。请完成拼图，或移除未完成的 XY 队列任务后再删除。".into(),
        ));
    }
    if delete_file {
        let png = indexed;
        match fs::symlink_metadata(&png.path) {
            Ok(_) => {
                if png.digest.is_none() {
                    return Err(StudioError::Validation(
                        "请先预览 PNG，或仅移出索引。".into(),
                    ));
                }
                png.read()?;
                fs::remove_file(&png.path)?;
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    if conn.execute("DELETE FROM archived_images WHERE id=?1", [id])? == 0 {
        return Err(missing());
    }
    Ok(())
}

/// Index external files in place. Unknown, damaged and concurrently removed
/// images are skipped individually; indexing errors are reported to the caller.
pub fn reindex_archive_directory(db: &StudioDb, archive_dir: &Path) -> StudioResult<usize> {
    if archive_dir.as_os_str().is_empty() {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    let dir = crate::retouch_history::canonical_root(archive_dir)?;
    let mut added = crate::retouch_history::reindex(db, &dir)?;
    for file in fs::read_dir(&dir)? {
        let file = file?;
        let path = file.path();
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
            || !file.file_type().is_ok_and(|kind| kind.is_file())
        {
            continue;
        }
        let Some(path) = path.to_str() else { continue };
        if db.connection().query_row(
            // A pending recovery owns this path even if its index insert failed.
            "SELECT EXISTS(SELECT 1 FROM archived_images WHERE path=?1
                           UNION ALL SELECT 1 FROM queue_archive_samples WHERE target_path=?1)",
            [path],
            |row| row.get::<_, bool>(0),
        )? {
            continue;
        }
        let Ok(bytes) = read_regular_file(Path::new(path)) else {
            continue;
        };
        let Ok((width, height)) = png_dimensions(&bytes) else {
            continue;
        };
        let Ok((record, resolved)) = read_record(&bytes, false) else {
            continue;
        };
        let model_hash = source_model_hash(&record.source).map(str::to_owned);
        let created_at = file
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or_else(
                || Local::now().timestamp(),
                |duration| duration.as_secs() as i64,
            );
        let digest = image_sha256(&bytes);
        let image = ArchivedImage {
            id: crate::retouch_history::original_id(db, &dir, Path::new(path), &digest)?
                .unwrap_or_else(|| Uuid::new_v4().simple().to_string()),
            path: path.into(),
            model: record.recipe.model,
            model_hash,
            seed: resolved.seed,
            width,
            height,
            tags: tags(&record.recipe, &resolved),
            starred: false,
            recipe: record.recipe,
            resolved,
            created_at,
        };
        added += usize::from(IndexRow::new(&image, &digest)?.insert(&db.connection(), true)?);
    }
    Ok(added)
}
