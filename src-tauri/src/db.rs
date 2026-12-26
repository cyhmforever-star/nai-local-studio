use crate::{
    domain::StudioSettings,
    error::{StudioError, StudioResult},
};
use parking_lot::{Mutex, MutexGuard};
use rusqlite::{params, Connection};
use std::{
    fs::{File, OpenOptions, TryLockError},
    path::Path,
};

pub struct StudioDb {
    connection: Mutex<Connection>,
    // Held until the last StudioCore (including its worker) has gone away.
    _owner: Option<File>,
}

impl StudioDb {
    pub fn open(path: impl AsRef<Path>) -> StudioResult<Self> {
        let path = path.as_ref();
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
        Self::initialize(Connection::open(path)?, Some(owner))
    }

    pub fn in_memory() -> StudioResult<Self> {
        Self::initialize(Connection::open_in_memory()?, None)
    }

    fn initialize(mut conn: Connection, owner: Option<File>) -> StudioResult<Self> {
        conn.pragma_update(None, "foreign_keys", true)?;
        let tx = conn.transaction()?;
        match tx.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? {
            0 => {
                tx.execute_batch(include_str!("schema.sql"))?;
                write_settings(&tx, &StudioSettings::default())?;
                tx.pragma_update(None, "user_version", 2)?;
            }
            1 => {
                // Don't scan external drives at startup. Legacy rows are bound
                // to their PNG on first preview, never by a delete command.
                tx.execute_batch("ALTER TABLE archived_images ADD COLUMN png_sha256 TEXT")?;
                tx.pragma_update(None, "user_version", 2)?;
            }
            2 => {}
            // Don't let an older binary modify a newer schema.
            _ => return Err(StudioError::Database),
        }
        tx.commit()?;
        Ok(Self {
            connection: Mutex::new(conn),
            _owner: owner,
        })
    }

    /// Short, synchronous queries only. Release the guard before any await.
    pub fn connection(&self) -> MutexGuard<'_, Connection> {
        self.connection.lock()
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
