-- Link Unlock — initial D1 schema.
-- Same tables as the original SQLite database, plus conversation_state
-- (bot conversation steps persisted in D1 instead of process memory).
-- links.id uses AUTOINCREMENT: global, monotonically increasing, never reused
-- (sqlite_sequence tracks the high-water mark even after deletes).

CREATE TABLE IF NOT EXISTS links (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id  INTEGER NOT NULL,
    open_url     TEXT NOT NULL,
    unlock_url   TEXT NOT NULL,
    created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS user_prefs (
    telegram_id     INTEGER PRIMARY KEY,
    saved_open_url  TEXT
);

CREATE TABLE IF NOT EXISTS approved_users (
    telegram_id  INTEGER PRIMARY KEY,
    status       TEXT NOT NULL DEFAULT 'approved'
                 CHECK (status IN ('approved', 'removed', 'banned')),
    added_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    added_by     INTEGER
);

CREATE TABLE IF NOT EXISTS conversation_state (
    telegram_id  INTEGER PRIMARY KEY,
    state        TEXT NOT NULL,
    data         TEXT NOT NULL DEFAULT '{}',
    updated_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_links_telegram_id ON links (telegram_id);
CREATE INDEX IF NOT EXISTS idx_approved_users_status ON approved_users (status);
