//! Durable row-major XY plans. Archived cells remain usable when their finished
//! queue rows are cleared; there are no PNG blobs in the sweep.
use super::store::write_items;
use crate::{
    db::StudioDb,
    domain::{GenerationRecipe, QueueItem, QueueStatus},
    vibe::image_sha256,
    xy::MAX_GRID_PNG_BYTES,
    StudioError, StudioResult,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{ErrorKind, Read},
    path::Path,
};

#[derive(Deserialize, Serialize)]
pub(super) struct SweepCell {
    pub item_id: String,
    pub archived_image_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct SweepContext {
    pub sweep_id: String,
    pub base_recipe: GenerationRecipe,
    pub seed: u64,
    pub cols: usize,
    pub rows: usize,
    pub x_title: String,
    pub y_title: Option<String>,
    pub x_labels: Vec<String>,
    pub y_labels: Vec<String>,
    pub cells: Vec<SweepCell>,
    pub finalizer_id: Option<String>,
    pub grid_archive_id: Option<String>,
}

/// XY jobs request exactly one image. An already archived result is never a
/// reason to generate another, even if committing sweep progress had failed.
pub(super) fn has_archived_cell(item: &QueueItem) -> bool {
    item.sweep_id.is_some() && !item.archived_image_ids.is_empty()
}

fn json(sweep: &SweepContext) -> StudioResult<String> {
    serde_json::to_string(sweep).map_err(|_| StudioError::Database)
}

pub(super) fn insert(tx: &Transaction<'_>, sweep: &SweepContext) -> StudioResult<()> {
    tx.execute(
        "INSERT INTO xy_sweeps (id, sweep_json) VALUES (?1, ?2)",
        params![sweep.sweep_id, json(sweep)?],
    )?;
    Ok(())
}

fn load(conn: &Connection, item: &QueueItem) -> StudioResult<Option<SweepContext>> {
    let Some(id) = &item.sweep_id else {
        return Ok(None);
    };
    let raw: Option<String> = conn
        .query_row(
            "SELECT sweep_json FROM xy_sweeps WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(|_| StudioError::Database))
        .transpose()
}

/// Persist the item's link and sweep progress together, including the
/// transition to a local-only grid job on the final cell.
pub(super) fn record_cell(
    db: &StudioDb,
    item: &QueueItem,
    archived_image_id: &str,
) -> StudioResult<Option<SweepContext>> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    let Some(mut sweep) = load(&tx, item)? else {
        // Pre-v3 or explicitly abandoned sweep: preserve the individual PNG.
        return Ok(None);
    };
    if let Some(finalizer_id) = &sweep.finalizer_id {
        return Ok((finalizer_id == &item.id).then_some(sweep));
    }
    let cell = sweep
        .cells
        .iter_mut()
        .find(|cell| cell.item_id == item.id)
        .ok_or(StudioError::Database)?;
    cell.archived_image_id = Some(archived_image_id.to_owned());
    if sweep
        .cells
        .iter()
        .all(|cell| cell.archived_image_id.is_some())
    {
        sweep.finalizer_id = Some(item.id.clone());
    }
    tx.execute(
        "UPDATE xy_sweeps SET sweep_json=?1 WHERE id=?2",
        params![json(&sweep)?, sweep.sweep_id],
    )?;
    write_items(&tx, [item])?;
    tx.commit()?;
    Ok(sweep.finalizer_id.is_some().then_some(sweep))
}

/// The path and fingerprint are durable before publication, so either side of
/// the file/index boundary can recover the exact sheet without reading cells.
#[derive(Deserialize, Serialize)]
pub(super) struct GridOutput {
    pub path: String,
    pub sha256: String,
}

impl GridOutput {
    pub(super) fn read_png(&self) -> StudioResult<Option<Vec<u8>>> {
        let path = Path::new(&self.path);
        let info = match fs::symlink_metadata(path) {
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            other => other?,
        };
        let changed = || StudioError::Validation("XY 拼图路径已被占用或文件已被更改。".into());
        if !info.is_file()
            || info.len() > MAX_GRID_PNG_BYTES as u64
            || fs::canonicalize(path)? != path
        {
            return Err(changed());
        }
        let mut bytes = Vec::with_capacity(info.len() as usize);
        File::open(path)?
            .take(MAX_GRID_PNG_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > MAX_GRID_PNG_BYTES || image_sha256(&bytes) != self.sha256 {
            return Err(changed());
        }
        Ok(Some(bytes))
    }
}

pub(super) fn grid_output(db: &StudioDb, sweep_id: &str) -> StudioResult<Option<GridOutput>> {
    let raw: Option<String> = db.connection().query_row(
        "SELECT json_extract(sweep_json, '$.grid_output') FROM xy_sweeps WHERE id=?1",
        [sweep_id],
        |row| row.get(0),
    )?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(|_| StudioError::Database))
        .transpose()
}

pub(super) fn reserve_grid(db: &StudioDb, sweep_id: &str, output: &GridOutput) -> StudioResult<()> {
    let raw = serde_json::to_string(output).map_err(|_| StudioError::Database)?;
    if db.connection().execute(
        "UPDATE xy_sweeps SET sweep_json=json_set(sweep_json, '$.grid_output', json(?2))
         WHERE id=?1 AND json_extract(sweep_json, '$.grid_archive_id') IS NULL",
        params![sweep_id, raw],
    )? != 1
    {
        return Err(StudioError::Database);
    }
    Ok(())
}

pub(super) fn record_grid(db: &StudioDb, sweep_id: &str, id: &str) -> StudioResult<()> {
    if db.connection().execute(
        "UPDATE xy_sweeps SET sweep_json=json_set(sweep_json, '$.grid_archive_id', ?2)
         WHERE id=?1 AND EXISTS (SELECT 1 FROM archived_images WHERE id=?2)",
        params![sweep_id, id],
    )? != 1
    {
        return Err(StudioError::Database);
    }
    Ok(())
}

pub(super) fn recover_archived_cell(
    tx: &Transaction<'_>,
    item: &mut QueueItem,
) -> StudioResult<bool> {
    if item.status != QueueStatus::Running || !has_archived_cell(item) {
        return Ok(false);
    }
    let Some(sweep) = load(tx, item)? else {
        return Ok(false);
    };
    let recorded = sweep
        .cells
        .iter()
        .any(|cell| cell.item_id == item.id && cell.archived_image_id.is_some());
    if !recorded
        || (sweep.finalizer_id.as_ref() == Some(&item.id) && sweep.grid_archive_id.is_none())
    {
        item.status = QueueStatus::Failed;
        item.error = Some("单图已保存，XY 拼图中断；重试只在本地合成。".into());
    } else {
        item.status = QueueStatus::Completed;
        item.error = None;
    }
    Ok(true)
}

pub(super) fn release_completed(tx: &Transaction<'_>, item: &QueueItem) -> StudioResult<()> {
    if let (QueueStatus::Completed, Some(sweep_id)) = (item.status, &item.sweep_id) {
        tx.execute(
            "DELETE FROM xy_sweeps WHERE id=?1
             AND json_extract(sweep_json, '$.finalizer_id')=?2
             AND json_extract(sweep_json, '$.grid_archive_id') IS NOT NULL",
            params![sweep_id, item.id],
        )?;
    }
    Ok(())
}

pub(super) fn prune_abandoned(tx: &Transaction<'_>) -> StudioResult<()> {
    // Removing an unarchived cell makes a full grid impossible. Removing a
    // failed finalizer explicitly abandons its local retry. Keep all PNG files.
    tx.execute(
        "DELETE FROM xy_sweeps WHERE EXISTS (
            SELECT 1 FROM json_each(sweep_json, '$.cells') AS cell
            WHERE (json_extract(cell.value, '$.archived_image_id') IS NULL
                   OR json_extract(cell.value, '$.item_id')=json_extract(sweep_json, '$.finalizer_id'))
              AND NOT EXISTS (SELECT 1 FROM queue_items WHERE id=json_extract(cell.value, '$.item_id'))
         )",
        [],
    )?;
    Ok(())
}
