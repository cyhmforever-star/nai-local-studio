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
    if items.is_empty() {
        return Ok(());
    }
    let mut conn = db.connection();
    let tx = conn.transaction()?;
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
    let json = serde_json::to_string(item).map_err(|_| StudioError::Database)?;
    let changed = db.connection().execute(
        "UPDATE queue_items SET status=?1, item_json=?2 WHERE id=?3",
        params![status_str(item.status), json, item.id],
    )?;
    if changed == 0 {
        return Err(StudioError::NotFound("Queue item".into()));
    }
    Ok(())
}

pub fn remove_queue_item(db: &StudioDb, id: &str) -> StudioResult<bool> {
    let deleted = db
        .connection()
        .execute("DELETE FROM queue_items WHERE id=?1", [id])?;
    Ok(deleted > 0)
}

pub fn clear_finished_queue_items(db: &StudioDb) -> StudioResult<usize> {
    let deleted = db.connection().execute(
        "DELETE FROM queue_items WHERE status IN ('Completed', 'Failed', 'Cancelled')",
        [],
    )?;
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
    {
        let mut stmt = tx.prepare("UPDATE queue_items SET status=?1, item_json=?2 WHERE id=?3")?;
        for item in &to_update {
            let json = serde_json::to_string(item).map_err(|_| StudioError::Database)?;
            stmt.execute(params![status_str(item.status), json, item.id])?;
        }
    }
    tx.commit()?;
    drop(conn);
    load_queue_items(db)
}

/// Recover items that were `Running` when the process terminated unexpectedly.
/// Paid items (`estimated_anlas > 0`) are never auto-re-run and become `MaybeProcessed`.
/// Free items (`estimated_anlas == 0`) become `Paused` so the user can resume intentionally.
pub fn recover_interrupted_items(db: &StudioDb) -> StudioResult<Vec<QueueItem>> {
    let mut conn = db.connection();
    let tx = conn.transaction()?;
    let interrupted: Vec<QueueItem> = {
        let mut stmt = tx.prepare(
            "SELECT item_json FROM queue_items WHERE status='Running' ORDER BY rowid ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut list = Vec::new();
        while let Some(row) = rows.next()? {
            let mut item = parse_item(&row.get::<_, String>(0)?)?;
            if item.estimated_anlas > 0 {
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
    {
        let mut stmt = tx.prepare("UPDATE queue_items SET status=?1, item_json=?2 WHERE id=?3")?;
        for item in &interrupted {
            let json = serde_json::to_string(item).map_err(|_| StudioError::Database)?;
            stmt.execute(params![status_str(item.status), json, item.id])?;
        }
    }
    tx.commit()?;
    drop(conn);
    load_queue_items(db)
}
