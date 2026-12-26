use super::sweeps::{self, SweepContext};
use crate::{
    db::StudioDb,
    domain::{QueueItem, QueueStatus},
    error::{StudioError, StudioResult},
};
use rusqlite::{params, OptionalExtension};

pub(crate) fn status_str(status: QueueStatus) -> &'static str {
    match status {
        QueueStatus::Pending => "Pending",
        QueueStatus::Running => "Running",
        QueueStatus::Paused => "Paused",
        QueueStatus::Completed => "Completed",
        QueueStatus::Failed => "Failed",
        QueueStatus::Cancelled => "Cancelled",
        QueueStatus::MaybeProcessed => "MaybeProcessed",
    }
}

fn parse_item(json: &str) -> StudioResult<QueueItem> {
    serde_json::from_str(json).map_err(|_| StudioError::Database)
}

pub fn load_queue_items(db: &StudioDb) -> StudioResult<Vec<QueueItem>> {
    let conn = db.connection();
    let mut stmt = conn.prepare("SELECT item_json FROM queue_items ORDER BY rowid ASC")?;
    let mut rows = stmt.query([])?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        let json: String = row.get(0)?;
        items.push(parse_item(&json)?);
    }
    Ok(items)
}

pub fn load_queue_item(db: &StudioDb, id: &str) -> StudioResult<Option<QueueItem>> {
    let json: Option<String> = db
        .connection()
        .query_row(
            "SELECT item_json FROM queue_items WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    json.as_deref().map(parse_item).transpose()
}

pub fn next_pending_queue_item(db: &StudioDb) -> StudioResult<Option<QueueItem>> {
    let json: Option<String> = db
        .connection()
        .query_row(
            "SELECT item_json FROM queue_items WHERE status='Pending' ORDER BY rowid ASC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?;
    json.as_deref().map(parse_item).transpose()
}

pub fn insert_queue_items(db: &StudioDb, items: &[QueueItem]) -> StudioResult<()> {
    insert_queue_items_with_sweep(db, items, None)
}

pub(super) fn insert_queue_items_with_sweep(
    db: &StudioDb,
    items: &[QueueItem],
    sweep: Option<&SweepContext>,
) -> StudioResult<()> {
    if items.is_empty() {
        return Ok(());
    }
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    if let Some(sweep) = sweep {
        sweeps::insert(&tx, sweep)?;
    }
    {
        let mut stmt = tx.prepare(
            "INSERT INTO queue_items (id, status, item_json, created_at) VALUES (?1, ?2, ?3, ?4)",
        )?;
        for item in items {
            let json = serde_json::to_string(item).map_err(|_| StudioError::Database)?;
            stmt.execute(params![
                item.id,
                status_str(item.status),
                json,
                item.created_at
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn update_queue_item(db: &StudioDb, item: &QueueItem) -> StudioResult<()> {
    update_queue_items(db, std::iter::once(item))
}

/// Resume must commit the new spending limits and status together, or neither.
pub(crate) fn update_queue_items<'a>(
    db: &StudioDb,
    items: impl IntoIterator<Item = &'a QueueItem>,
) -> StudioResult<()> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    write_items(&tx, items)?;
    tx.commit()?;
    Ok(())
}

pub(super) fn write_items<'a>(
    tx: &rusqlite::Transaction<'_>,
    items: impl IntoIterator<Item = &'a QueueItem>,
) -> StudioResult<()> {
    let mut stmt = tx.prepare("UPDATE queue_items SET status=?1, item_json=?2 WHERE id=?3")?;
    for item in items {
        let json = serde_json::to_string(item).map_err(|_| StudioError::Database)?;
        if stmt.execute(params![status_str(item.status), json, item.id])? == 0 {
            return Err(StudioError::NotFound("Queue item".into()));
        }
        sweeps::release_completed(tx, item)?;
    }
    Ok(())
}

pub fn remove_queue_item(db: &StudioDb, id: &str) -> StudioResult<bool> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    let deleted = tx.execute("DELETE FROM queue_items WHERE id=?1", [id])?;
    if deleted > 0 {
        sweeps::prune_abandoned(&tx)?;
    }
    tx.commit()?;
    Ok(deleted > 0)
}

pub fn clear_finished_queue_items(db: &StudioDb) -> StudioResult<usize> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    let deleted = tx.execute(
        "DELETE FROM queue_items WHERE status IN ('Completed', 'Failed', 'Cancelled')",
        [],
    )?;
    if deleted > 0 {
        sweeps::prune_abandoned(&tx)?;
    }
    tx.commit()?;
    Ok(deleted)
}

pub fn transition_status_bulk(
    db: &StudioDb,
    from: QueueStatus,
    to: QueueStatus,
) -> StudioResult<Vec<QueueItem>> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    let to_update: Vec<QueueItem> = {
        let mut stmt =
            tx.prepare("SELECT item_json FROM queue_items WHERE status=?1 ORDER BY rowid ASC")?;
        let mut rows = stmt.query([status_str(from)])?;
        let mut list = Vec::new();
        while let Some(row) = rows.next()? {
            let mut item = parse_item(&row.get::<_, String>(0)?)?;
            item.status = to;
            list.push(item);
        }
        list
    };
    write_items(&tx, &to_update)?;
    tx.commit()?;
    drop(conn);
    load_queue_items(db)
}

/// Unsent work belongs to the previous session. Never let a new enqueue
/// silently submit it. Only paid requests that had started may have been billed.
pub fn recover_interrupted_items(db: &StudioDb) -> StudioResult<Vec<QueueItem>> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    let interrupted: Vec<QueueItem> = {
        let mut stmt = tx.prepare(
            "SELECT item_json FROM queue_items WHERE status IN ('Running','Pending') ORDER BY rowid ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut list = Vec::new();
        while let Some(row) = rows.next()? {
            let mut item = parse_item(&row.get::<_, String>(0)?)?;
            if sweeps::recover_archived_cell(&tx, &mut item)? {
                list.push(item);
                continue;
            }
            if item.status == QueueStatus::Running && item.estimated_anlas > 0 {
                item.status = QueueStatus::MaybeProcessed;
                item.error = Some(
                    "Studio closed while this paid request was in progress; verify Anlas balance before retrying"
                        .into(),
                );
            } else {
                item.status = QueueStatus::Paused;
                item.error = Some("Interrupted before completion; resume to run".into());
            }
            list.push(item);
        }
        list
    };
    write_items(&tx, &interrupted)?;
    tx.commit()?;
    drop(conn);
    load_queue_items(db)
}
