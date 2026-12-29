-- Exactly one typed settings row. No arbitrary key/value or credential column.
CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    archive_dir TEXT NOT NULL,
    anlas_guardrail_enabled INTEGER NOT NULL CHECK (anlas_guardrail_enabled IN (0, 1)),
    default_model TEXT NOT NULL,
    stream_previews INTEGER NOT NULL CHECK (stream_previews IN (0, 1)),
    request_interval_ms INTEGER NOT NULL CHECK (request_interval_ms >= 0)
);
CREATE TABLE IF NOT EXISTS vibe_cache (
    image_sha256 TEXT NOT NULL,
    model TEXT NOT NULL,
    params_sha256 TEXT NOT NULL,
    encoding TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (image_sha256, model, params_sha256)
);
-- Committed before the paid POST; kept if submission or billing is uncertain.
CREATE TABLE IF NOT EXISTS vibe_encode_reservations (
    image_sha256 TEXT NOT NULL,
    model TEXT NOT NULL,
    params_sha256 TEXT NOT NULL,
    PRIMARY KEY (image_sha256, model, params_sha256)
);
CREATE TABLE IF NOT EXISTS snippets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    text TEXT NOT NULL
);
-- Independent of mounted snippets: applying a preset copies authored text.
CREATE TABLE IF NOT EXISTS text_presets (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('artist', 'prompt', 'outfit')),
    name TEXT NOT NULL COLLATE NOCASE,
    prompt TEXT NOT NULL,
    negative_prompt TEXT NOT NULL,
    UNIQUE (kind, name)
);
CREATE TABLE IF NOT EXISTS character_cards (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    card_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wildcards (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    entries_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS queue_items (
    id TEXT PRIMARY KEY NOT NULL,
    status TEXT NOT NULL,
    item_json TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS queue_status ON queue_items(status, created_at);
-- Retouch requests keep a private source snapshot until local composition
-- finishes. A request receipt outlives queue cleanup to prevent a replay.
CREATE TABLE IF NOT EXISTS queue_retouch (
    item_id TEXT PRIMARY KEY NOT NULL REFERENCES queue_items(id) ON DELETE CASCADE,
    details_json TEXT NOT NULL,
    source_png BLOB,
    response_json TEXT
);
CREATE TABLE IF NOT EXISTS retouch_receipts (
    item_id TEXT PRIMARY KEY NOT NULL,
    draft_sha256 TEXT NOT NULL
);
-- NULL count means the request began but no complete response was staged.
CREATE TABLE IF NOT EXISTS queue_archive_jobs (
    item_id TEXT PRIMARY KEY NOT NULL REFERENCES queue_items(id) ON DELETE CASCADE,
    effective_model TEXT NOT NULL,
    received_count INTEGER CHECK (received_count >= 0)
);
CREATE TABLE IF NOT EXISTS queue_archive_samples (
    item_id TEXT NOT NULL REFERENCES queue_archive_jobs(item_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    archive_id TEXT NOT NULL UNIQUE,
    target_path TEXT,
    png BLOB NOT NULL,
    PRIMARY KEY (item_id, ordinal)
);
CREATE TABLE IF NOT EXISTS xy_sweeps (
    id TEXT PRIMARY KEY NOT NULL,
    sweep_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archived_images (
    id TEXT PRIMARY KEY NOT NULL,
    path TEXT NOT NULL UNIQUE,
    model TEXT NOT NULL,
    model_hash TEXT,
    seed INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    tags_json TEXT NOT NULL,
    starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
    recipe_json TEXT NOT NULL,
    resolved_json TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    png_sha256 TEXT,
    reindexed INTEGER CHECK (reindexed IN (0, 1))
);
CREATE INDEX IF NOT EXISTS archive_time ON archived_images(created_at DESC);
CREATE INDEX IF NOT EXISTS archive_model ON archived_images(model, created_at DESC);
CREATE INDEX IF NOT EXISTS archive_seed ON archived_images(seed);
CREATE INDEX IF NOT EXISTS archive_starred ON archived_images(starred, created_at DESC);
-- Only the result owns a foreign key. Removing an original from the gallery
-- or clearing a completed queue must not remove descendants or their lineage.
CREATE TABLE IF NOT EXISTS retouch_history (
    archive_id TEXT PRIMARY KEY NOT NULL REFERENCES archived_images(id) ON DELETE CASCADE,
    root_id TEXT NOT NULL,
    root_filename TEXT,
    root_sha256 TEXT,
    source_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    role TEXT NOT NULL,
    draft_json TEXT NOT NULL,
    in_gallery INTEGER NOT NULL DEFAULT 0 CHECK (in_gallery IN (0, 1)),
    UNIQUE (group_id, ordinal)
);
CREATE INDEX IF NOT EXISTS retouch_lineage ON retouch_history(root_id);
CREATE INDEX IF NOT EXISTS retouch_origins ON retouch_history(root_filename, root_sha256);
