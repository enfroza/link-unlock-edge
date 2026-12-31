-- Link Unlock — analytics events (also created lazily by the Worker,
-- so running this manually is optional).
CREATE TABLE IF NOT EXISTS link_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    link_id    INTEGER NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('click', 'unlock')),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_link_events_link_kind ON link_events (link_id, kind);
