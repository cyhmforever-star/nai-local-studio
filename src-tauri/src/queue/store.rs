use super::archive_recovery::{self, RECEIVED, UNAVAILABLE};
use super::retouch;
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

pub(super) fn has_active_items(db: &StudioDb) -> StudioResult<bool> {
    Ok(db.connection().query_row(
        "SELECT EXISTS(SELECT 1 FROM queue_items WHERE status IN ('Pending','Running'))",
        [],
        |row| row.get(0),
    )?)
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

pub(super) fn next_pending_archive(db: &StudioDb) -> StudioResult<Option<QueueItem>> {
    let conn = db.connection();
    let mut stmt = conn.prepare(
        "SELECT q.id, q.item_json, a.received_count FROM queue_items q
         JOIN queue_archive_jobs a ON a.item_id=q.id WHERE q.status='Pending' ORDER BY q.rowid ASC",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let received: Option<usize> = row.get(2)?;
        if received.is_some_and(|n| n > 0)
            || (received.is_none()
                && archive_recovery::spool_count(db, &row.get::<_, String>(0)?).is_some())
        {
            return parse_item(&row.get::<_, String>(1)?).map(Some);
        }
    }
    Ok(None)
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
    insert_items(&tx, items)?;
    tx.commit()?;
    Ok(())
}

pub(super) fn insert_items(
    tx: &rusqlite::Transaction<'_>,
    items: &[QueueItem],
) -> StudioResult<()> {
    let mut stmt = tx.prepare(
        "INSERT INTO queue_items (id, status, item_json, created_at) VALUES (?1, ?2, ?3, ?4)",
    )?;
    for item in items {
        let json = serde_json::to_string(item).map_err(|_| StudioError::Database)?;
        if stmt.execute(params![
            item.id,
            status_str(item.status),
            json,
            item.created_at
        ])? != 1
        {
            return Err(StudioError::Database);
        }
    }
    Ok(())
}

pub fn update_queue_item(db: &StudioDb, item: &QueueItem) -> StudioResult<()> {
    update_queue_items(db, std::iter::once(item))
}

/// Never release the raw bytes before the successful queue state is durable.
pub(super) fn finish_archived_item(db: &StudioDb, item: &QueueItem) -> StudioResult<()> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    write_items(&tx, [item])?;
    tx.execute(
        "DELETE FROM queue_archive_jobs WHERE item_id=?1",
        [&item.id],
    )?;
    if retouch::is_id(&item.id) {
        // The durable history owns the version now. Discard the temporary source
        // snapshot, but keep the tiny receipt even when the queue is cleared.
        if tx.execute("DELETE FROM queue_retouch WHERE item_id=?1", [&item.id])? != 1 {
            return Err(StudioError::Database);
        }
    }
    tx.commit()?;
    Ok(())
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
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM queue_archive_jobs WHERE item_id=?1 AND received_count IS NULL)",
        [id], |row| row.get::<_, bool>(0),
    )? && archive_recovery::has_spool(db, id) {
        return Ok(false);
    }
    let deleted = tx.execute(
        "DELETE FROM queue_items WHERE id=?1 AND NOT EXISTS (
                 SELECT 1 FROM queue_archive_jobs WHERE item_id=?1 AND received_count > 0)",
        [id],
    )?;
    if deleted > 0 {
        sweeps::prune_abandoned(&tx)?;
    }
    tx.commit()?;
    Ok(deleted > 0)
}

pub fn clear_finished_queue_items(db: &StudioDb) -> StudioResult<usize> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    let candidates = {
        let mut stmt = tx.prepare(
            "SELECT q.id, a.item_id IS NOT NULL FROM queue_items q
             LEFT JOIN queue_archive_jobs a ON a.item_id=q.id
             WHERE q.status IN ('Completed', 'Failed', 'Cancelled')
             AND (a.received_count IS NULL OR a.received_count=0)",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    let mut deleted = 0;
    for (id, reserved) in candidates {
        if !reserved || !archive_recovery::has_spool(db, &id) {
            deleted += tx.execute("DELETE FROM queue_items WHERE id=?1", [id])?;
        }
    }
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
/// silently submit it. Staged outputs are local-only; an unfinished send may
/// have been billed or returned images that were not yet durably staged.
pub fn recover_interrupted_items(db: &StudioDb) -> StudioResult<Vec<QueueItem>> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    // A crash between SQLite commit and journal unlink can leave a duplicate.
    // Only clean journals superseded by a fully committed staging transaction.
    {
        let mut stmt = tx.prepare(
            "SELECT a.item_id FROM queue_archive_jobs a WHERE a.received_count > 0
             AND a.received_count=(SELECT count(*) FROM queue_archive_samples s WHERE s.item_id=a.item_id)",
        )?;
        let ids = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for id in ids {
            archive_recovery::discard_spool(db, &id?);
        }
    }
    let interrupted: Vec<QueueItem> = {
        let mut stmt = tx.prepare(
            "SELECT q.item_json, a.item_id IS NOT NULL, a.received_count
             FROM queue_items q LEFT JOIN queue_archive_jobs a ON a.item_id=q.id
             WHERE q.status IN ('Running','Pending') ORDER BY q.rowid ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut list = Vec::new();
        while let Some(row) = rows.next()? {
            let mut item = parse_item(&row.get::<_, String>(0)?)?;
            let staged = row.get::<_, bool>(1)?;
            let received = row.get::<_, Option<usize>>(2)?;
            if (!staged
                || (sweeps::has_archived_cell(&item)
                    && received == Some(item.archived_image_ids.len())
                    && archive_recovery::verified_for_xy(&tx, &item)?))
                && sweeps::recover_archived_cell(&tx, &mut item)?
            {
                tx.execute(
                    "DELETE FROM queue_archive_jobs WHERE item_id=?1",
                    [&item.id],
                )?;
                list.push(item);
                continue;
            }
            if staged {
                item.status = QueueStatus::MaybeProcessed;
                item.error = Some(
                    if received.is_some_and(|n| n > 0)
                        || (received.is_none()
                            && archive_recovery::spool_count(db, &item.id).is_some())
                    {
                        RECEIVED.into()
                    } else {
                        UNAVAILABLE.into()
                    },
                );
            } else if item.status == QueueStatus::Running
                && (item.estimated_anlas > 0 || !item.archived_image_ids.is_empty())
            {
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
