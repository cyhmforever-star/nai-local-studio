use crate::{
    domain::StudioSettings,
    error::{StudioError, StudioResult},
};
use parking_lot::{Mutex, MutexGuard};
use rusqlite::{params, Connection};
use std::{
    fs::{File, OpenOptions, TryLockError},
    path::{Path, PathBuf},
};

pub struct StudioDb {
    connection: Mutex<Connection>,
    // Held until the last StudioCore drops, or an installed update takes over.
    owner: Mutex<Option<File>>,
    archive_recovery_dir: Option<PathBuf>,
}

impl StudioDb {
    pub fn open(path: impl AsRef<Path>) -> StudioResult<Self> {
        let path = path.as_ref();
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let recovery_dir = path
            .file_name()
            .zip(parent.canonicalize().ok())
            .map(|(name, dir)| {
                let mut path = dir.join(name).into_os_string();
                path.push(".archive-recovery");
                path.into()
            });
        // SQLite serializes transactions, not a worker's entire POST. An OS
        // lock must precede migrations and interrupted-queue recovery. Leave
        // the empty sidecar in place; closing the handle releases the lock.
        let mut lock_path = path.as_os_str().to_owned();
        lock_path.push(".lock");
        let owner = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)?;
        match owner.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(StudioError::DatabaseInUse),
            Err(TryLockError::Error(err)) => return Err(err.into()),
        }
        Self::initialize(Connection::open(path)?, Some(owner), recovery_dir)
    }

    pub fn in_memory() -> StudioResult<Self> {
        Self::initialize(Connection::open_in_memory()?, None, None)
    }

    fn initialize(
        mut conn: Connection,
        owner: Option<File>,
        archive_recovery_dir: Option<PathBuf>,
    ) -> StudioResult<Self> {
        conn.pragma_update(None, "foreign_keys", true)?;
        // A paid send relies on its reservation having reached durable storage.
        conn.pragma_update(None, "synchronous", "FULL")?;
        let tx = conn.transaction()?;
        let version = tx.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))?;
        if !matches!(version, 0..=5) {
            // Don't let an older binary modify a newer schema.
            return Err(StudioError::Database);
        }
        if version < 5 {
            tx.execute_batch(include_str!("schema.sql"))?;
        }
        if version < 3 {
            let has_fingerprint: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('archived_images') WHERE name='png_sha256')",
                [],
                |row| row.get(0),
            )?;
            if !has_fingerprint {
                // Legacy rows bind to the PNG on first preview, never on delete.
                tx.execute_batch("ALTER TABLE archived_images ADD COLUMN png_sha256 TEXT")?;
            }
            let has_settings: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM settings WHERE id=1)",
                [],
                |row| row.get(0),
            )?;
            if !has_settings {
                write_settings(&tx, &StudioSettings::default())?;
            }
            crate::vibe::reserve_legacy_ambiguous(&tx)?;
        }
        if version < 4 {
            // IF NOT EXISTS can silently accept an unrelated table or view.
            // Prepare, never execute: require writable columns and both unique
            // keys before committing a version that older clients cannot open.
            tx.prepare(
                "INSERT INTO text_presets(id, kind, name, prompt, negative_prompt)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO NOTHING
                 ON CONFLICT(kind, name COLLATE NOCASE) DO NOTHING",
            )?;
        }
        if version < 5 {
            let has_provenance: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('archived_images') WHERE name='reindexed')",
                [],
                |row| row.get(0),
            )?;
            if !has_provenance {
                // Older archives mix local recipes and imported metadata.
                // Leave those rows unknown rather than guessing their origin.
                tx.execute_batch("ALTER TABLE archived_images ADD COLUMN reindexed INTEGER CHECK (reindexed IN (0, 1))")?;
            }
            tx.prepare(
                "INSERT INTO retouch_history
                 (archive_id, root_id, source_id, group_id, ordinal, role, draft_json, in_gallery, root_filename, root_sha256)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                 ON CONFLICT(archive_id) DO NOTHING
                 ON CONFLICT(group_id, ordinal) DO NOTHING",
            )?;
            tx.prepare(
                "INSERT INTO queue_retouch (item_id, details_json, source_png, response_json)
                 VALUES (?1, ?2, ?3, ?4) ON CONFLICT(item_id) DO NOTHING",
            )?;
            tx.prepare(
                "INSERT INTO retouch_receipts (item_id, draft_sha256)
                 VALUES (?1, ?2) ON CONFLICT(item_id) DO NOTHING",
            )?;
            tx.pragma_update(None, "user_version", 5)?;
        }
        tx.commit()?;
        Ok(Self {
            connection: Mutex::new(conn),
            owner: Mutex::new(owner),
            archive_recovery_dir,
        })
    }

    pub(crate) fn archive_recovery_dir(&self) -> Option<&Path> {
        self.archive_recovery_dir.as_deref()
    }

    /// Short, synchronous queries only. Release the guard before any await.
    pub fn connection(&self) -> MutexGuard<'_, Connection> {
        self.connection.lock()
    }

    pub(crate) fn retire_for_restart(&self) -> StudioResult<()> {
        // Drain any current query and close SQLite before dropping the sidecar
        // lock. Late IPC on old core clones sees no tables, never the live DB.
        let mut connection = self.connection.lock();
        *connection = Connection::open_in_memory()?;
        drop(self.owner.lock().take());
        Ok(())
    }

    pub fn load_settings(&self) -> StudioResult<StudioSettings> {
        let conn = self.connection();
        let mut statement = conn.prepare(
            "SELECT archive_dir, anlas_guardrail_enabled, default_model,
             stream_previews, request_interval_ms FROM settings WHERE id = 1",
        )?;
        let mut rows = statement.query([])?;
        let row = rows.next()?.ok_or(StudioError::Database)?;
        let model: String = row.get(2)?;
        Ok(StudioSettings {
            archive_dir: row.get(0)?,
            anlas_guardrail_enabled: row.get(1)?,
            default_model: serde_json::from_value(model.into())
                .map_err(|_| StudioError::Database)?,
            stream_previews: row.get(3)?,
            request_interval_ms: row.get(4)?,
        })
    }

    pub fn save_settings(&self, settings: &StudioSettings) -> StudioResult<()> {
        write_settings(&self.connection(), settings)
    }
}

fn write_settings(conn: &Connection, settings: &StudioSettings) -> StudioResult<()> {
    // Reject accidental pastes into the only free-form settings field.
    if settings.archive_dir.contains("pst-") || settings.archive_dir.contains('\0') {
        return Err(StudioError::InvalidArchiveDirectory);
    }
    conn.execute(
        "INSERT INTO settings (id, archive_dir, anlas_guardrail_enabled, default_model,
            stream_previews, request_interval_ms) VALUES (1, ?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (id) DO UPDATE SET archive_dir=excluded.archive_dir,
            anlas_guardrail_enabled=excluded.anlas_guardrail_enabled,
            default_model=excluded.default_model, stream_previews=excluded.stream_previews,
            request_interval_ms=excluded.request_interval_ms",
        params![
            settings.archive_dir,
            settings.anlas_guardrail_enabled,
            settings.default_model.as_str(),
            settings.stream_previews,
            settings.request_interval_ms,
        ],
    )?;
    Ok(())
}
