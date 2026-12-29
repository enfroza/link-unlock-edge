-- Link Unlock — subscriptions (manual bank transfer / eZ Cash, admin-approved).
-- plan: starter (Rs.490/mo, 200 links/month) | pro (Rs.990/mo, unlimited)
--       | lifetime (Rs.9,900 once, Pro features forever).
-- expires_at NULL = lifetime (never expires).

CREATE TABLE IF NOT EXISTS subscriptions (
    telegram_id  INTEGER PRIMARY KEY,
    plan         TEXT NOT NULL CHECK (plan IN ('starter', 'pro', 'lifetime')),
    expires_at   TIMESTAMP,
    updated_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
