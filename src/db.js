// D1 data layer. Mirrors the original SQLite layer in main.py:
// authorization is re-read on every update and enforced inside write SQL,
// ownership is part of every link query, removed/banned users keep their
// data and their public links keep working.

import { STATUS_APPROVED, STATUS_BANNED, STATUS_REMOVED } from "./lib.js";

function authCondition(telegramId, adminId) {
  if (telegramId === adminId) return { sql: "1 = 1", params: [] };
  return {
    sql: "EXISTS (SELECT 1 FROM approved_users WHERE telegram_id = ? AND status = 'approved')",
    params: [telegramId],
  };
}

export async function getUserStatus(db, telegramId) {
  const row = await db
    .prepare("SELECT status FROM approved_users WHERE telegram_id = ?")
    .bind(telegramId)
    .first();
  return row ? row.status : null;
}

export async function isAuthorized(db, telegramId, adminId) {
  if (telegramId === adminId) return true;
  return (await getUserStatus(db, telegramId)) === STATUS_APPROVED;
}

async function linkCountFor(db, telegramId) {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM links WHERE telegram_id = ?")
    .bind(telegramId)
    .first();
  return row ? row.n : 0;
}

/** result: added|readded|already|banned|owner */
export async function approveUser(db, target, admin, adminId) {
  if (target === adminId) return { result: "owner", links: 0 };
  const status = await getUserStatus(db, target);
  const links = await linkCountFor(db, target);
  if (status === null) {
    await db
      .prepare(
        "INSERT INTO approved_users (telegram_id, status, added_by) VALUES (?, 'approved', ?)",
      )
      .bind(target, admin)
      .run();
    return { result: "added", links };
  }
  if (status === STATUS_APPROVED) return { result: "already", links };
  if (status === STATUS_BANNED) return { result: "banned", links };
  await db
    .prepare(
      "UPDATE approved_users SET status = 'approved', added_by = ?, updated_at = CURRENT_TIMESTAMP WHERE telegram_id = ?",
    )
    .bind(admin, target)
    .run();
  return { result: "readded", links };
}

/** result: removed|already_removed|banned|unknown|owner. Never touches links/prefs. */
export async function removeUser(db, target, adminId) {
  if (target === adminId) return { result: "owner", links: 0 };
  const status = await getUserStatus(db, target);
  const links = await linkCountFor(db, target);
  if (status === null) return { result: "unknown", links };
  if (status === STATUS_BANNED) return { result: "banned", links };
  if (status === STATUS_REMOVED) return { result: "already_removed", links };
  await db
    .prepare(
      "UPDATE approved_users SET status = 'removed', updated_at = CURRENT_TIMESTAMP WHERE telegram_id = ?",
    )
    .bind(target)
    .run();
  await clearConversation(db, target);
  return { result: "removed", links };
}

/** result: banned|banned_new|already_banned|owner. Never touches links/prefs. */
export async function banUser(db, target, admin, adminId) {
  if (target === adminId) return { result: "owner", links: 0 };
  const status = await getUserStatus(db, target);
  const links = await linkCountFor(db, target);
  if (status === STATUS_BANNED) return { result: "already_banned", links };
  if (status === null) {
    await db
      .prepare(
        "INSERT INTO approved_users (telegram_id, status, added_by) VALUES (?, 'banned', ?)",
      )
      .bind(target, admin)
      .run();
    await clearConversation(db, target);
    return { result: "banned_new", links };
  }
  await db
    .prepare(
      "UPDATE approved_users SET status = 'banned', updated_at = CURRENT_TIMESTAMP WHERE telegram_id = ?",
    )
    .bind(target)
    .run();
  await clearConversation(db, target);
  return { result: "banned", links };
}

/** Lifts a ban; the user ends up 'removed' and must be re-approved explicitly. */
export async function unbanUser(db, target, adminId) {
  if (target === adminId) return { result: "owner", links: 0 };
  const status = await getUserStatus(db, target);
  const links = await linkCountFor(db, target);
  if (status === null) return { result: "unknown", links };
  if (status !== STATUS_BANNED) return { result: "not_banned", links };
  await db
    .prepare(
      "UPDATE approved_users SET status = 'removed', updated_at = CURRENT_TIMESTAMP WHERE telegram_id = ?",
    )
    .bind(target)
    .run();
  return { result: "unbanned", links };
}

const USER_FILTERS = {
  approved: "u.status = 'approved'",
  removed: "u.status = 'removed'",
  banned: "u.status = 'banned'",
  all: "1 = 1",
};

export async function listUsers(db, statusFilter, limit, offset) {
  const where = USER_FILTERS[statusFilter] ?? USER_FILTERS.approved;
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM approved_users u WHERE ${where}`)
    .first();
  const { results } = await db
    .prepare(
      `SELECT u.telegram_id, u.status, u.added_at, u.updated_at, u.added_by,
              (SELECT COUNT(*) FROM links l WHERE l.telegram_id = u.telegram_id) AS link_count
       FROM approved_users u WHERE ${where}
       ORDER BY u.added_at DESC, u.telegram_id DESC LIMIT ? OFFSET ?`,
    )
    .bind(limit, offset)
    .all();
  return { rows: results, total: totalRow ? totalRow.n : 0 };
}

export async function getUserInfo(db, target) {
  const access = await db
    .prepare("SELECT * FROM approved_users WHERE telegram_id = ?")
    .bind(target)
    .first();
  const links = await db
    .prepare(
      `SELECT COUNT(*) AS n, MIN(id) AS first_id, MAX(id) AS last_id,
              MAX(created_at) AS last_created FROM links WHERE telegram_id = ?`,
    )
    .bind(target)
    .first();
  const pref = await db
    .prepare("SELECT saved_open_url FROM user_prefs WHERE telegram_id = ?")
    .bind(target)
    .first();
  if (!access && (!links || links.n === 0) && !pref) return null;
  return {
    access: access ?? null,
    link_count: links ? links.n : 0,
    first_id: links ? links.first_id : null,
    last_id: links ? links.last_id : null,
    last_created: links ? links.last_created : null,
    saved_open_url: pref ? pref.saved_open_url : null,
  };
}

export async function getSystemStats(db, adminId) {
  const stats = { approved: 0, removed: 0, banned: 0 };
  const { results } = await db
    .prepare("SELECT status, COUNT(*) AS n FROM approved_users GROUP BY status")
    .all();
  for (const row of results) stats[row.status] = row.n;
  const agg = await db
    .prepare(
      `SELECT COUNT(*) AS total, COUNT(DISTINCT telegram_id) AS creators,
              COALESCE(MAX(id), 0) AS last_id,
              COALESCE(SUM(created_at >= datetime('now', '-1 day')), 0) AS last_day
       FROM links`,
    )
    .first();
  const inactive = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM links WHERE telegram_id != ? AND telegram_id NOT IN
       (SELECT telegram_id FROM approved_users WHERE status = 'approved')`,
    )
    .bind(adminId)
    .first();
  return {
    ...stats,
    total_links: agg ? agg.total : 0,
    creators: agg ? agg.creators : 0,
    last_id: agg ? agg.last_id : 0,
    links_last_24h: agg ? agg.last_day : 0,
    links_without_access: inactive ? inactive.n : 0,
  };
}

// ---- links -----------------------------------------------------------------

const UPSERT_PREF =
  "INSERT INTO user_prefs (telegram_id, saved_open_url) VALUES (?, ?) " +
  "ON CONFLICT(telegram_id) DO UPDATE SET saved_open_url = excluded.saved_open_url";

/**
 * Insert a link and save the Open URL preference. Authorization is re-checked
 * inside the INSERT. Returns the new global ID, or null if not authorized.
 */
export async function createLink(db, telegramId, openUrl, unlockUrl, adminId) {
  const cond = authCondition(telegramId, adminId);
  const res = await db
    .prepare(
      `INSERT INTO links (telegram_id, open_url, unlock_url) SELECT ?, ?, ? WHERE ${cond.sql}`,
    )
    .bind(telegramId, openUrl, unlockUrl, ...cond.params)
    .run();
  if (!res.meta || res.meta.changes !== 1) return null;
  const linkId = res.meta.last_row_id;
  await db.prepare(UPSERT_PREF).bind(telegramId, openUrl).run();
  return linkId;
}

/** Public lookup for the gate page. Works regardless of creator's bot access. */
export async function getLinkPublic(db, linkId) {
  return db
    .prepare("SELECT id, telegram_id, open_url, unlock_url FROM links WHERE id = ?")
    .bind(linkId)
    .first();
}

export async function getLinkForUser(db, linkId, telegramId) {
  return db
    .prepare("SELECT * FROM links WHERE id = ? AND telegram_id = ?")
    .bind(linkId, telegramId)
    .first();
}

export async function countLinksForUser(db, telegramId) {
  return linkCountFor(db, telegramId);
}

export async function getLinksForUser(db, telegramId, limit, offset) {
  const { results } = await db
    .prepare(
      "SELECT * FROM links WHERE telegram_id = ? ORDER BY id DESC LIMIT ? OFFSET ?",
    )
    .bind(telegramId, limit, offset)
    .all();
  return results;
}

/** Ownership AND authorization are part of the SQL. */
export async function updateLink(db, linkId, telegramId, field, value, adminId) {
  if (field !== "open_url" && field !== "unlock_url") return false;
  const cond = authCondition(telegramId, adminId);
  const res = await db
    .prepare(
      `UPDATE links SET ${field} = ? WHERE id = ? AND telegram_id = ? AND ${cond.sql}`,
    )
    .bind(value, linkId, telegramId, ...cond.params)
    .run();
  if (!res.meta || res.meta.changes !== 1) return false;
  if (field === "open_url") {
    await db.prepare(UPSERT_PREF).bind(telegramId, value).run();
  }
  return true;
}

export async function deleteLink(db, linkId, telegramId, adminId) {
  const cond = authCondition(telegramId, adminId);
  const res = await db
    .prepare(`DELETE FROM links WHERE id = ? AND telegram_id = ? AND ${cond.sql}`)
    .bind(linkId, telegramId, ...cond.params)
    .run();
  return Boolean(res.meta && res.meta.changes === 1);
}

export async function getSavedOpenUrl(db, telegramId) {
  const pref = await db
    .prepare("SELECT saved_open_url FROM user_prefs WHERE telegram_id = ?")
    .bind(telegramId)
    .first();
  if (pref && pref.saved_open_url) return pref.saved_open_url;
  // Fallback (original behaviour): most recent open_url from this user's links.
  const row = await db
    .prepare(
      "SELECT open_url FROM links WHERE telegram_id = ? ORDER BY id DESC LIMIT 1",
    )
    .bind(telegramId)
    .first();
  return row && row.open_url ? row.open_url : null;
}

export async function setSavedOpenUrl(db, telegramId, openUrl, adminId) {
  const cond = authCondition(telegramId, adminId);
  const res = await db
    .prepare(
      "INSERT INTO user_prefs (telegram_id, saved_open_url) SELECT ?, ? " +
        `WHERE ${cond.sql} ` +
        "ON CONFLICT(telegram_id) DO UPDATE SET saved_open_url = excluded.saved_open_url",
    )
    .bind(telegramId, openUrl, ...cond.params)
    .run();
  return Boolean(res.meta && res.meta.changes === 1);
}

/** Change open_url on every link the user owns + saved pref. Returns count. */
export async function updateAllOpenUrls(db, telegramId, openUrl, adminId) {
  const cond = authCondition(telegramId, adminId);
  const res = await db
    .prepare(`UPDATE links SET open_url = ? WHERE telegram_id = ? AND ${cond.sql}`)
    .bind(openUrl, telegramId, ...cond.params)
    .run();
  await db.prepare(UPSERT_PREF).bind(telegramId, openUrl).run();
  return res.meta ? res.meta.changes : 0;
}

export async function listAllLinks(db, limit, offset) {
  const totalRow = await db.prepare("SELECT COUNT(*) AS n FROM links").first();
  const { results } = await db
    .prepare("SELECT * FROM links ORDER BY id DESC LIMIT ? OFFSET ?")
    .bind(limit, offset)
    .all();
  return { rows: results, total: totalRow ? totalRow.n : 0 };
}

// ---- conversation state (persisted in D1, survives Worker restarts) --------

export async function getConversation(db, telegramId) {
  const row = await db
    .prepare("SELECT state, data FROM conversation_state WHERE telegram_id = ?")
    .bind(telegramId)
    .first();
  if (!row) return null;
  let data = {};
  try {
    data = JSON.parse(row.data || "{}");
  } catch {
    data = {};
  }
  return { state: row.state, data };
}

export async function setConversation(db, telegramId, state, data) {
  await db
    .prepare(
      `INSERT INTO conversation_state (telegram_id, state, data, updated_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(telegram_id) DO UPDATE SET state = excluded.state,
         data = excluded.data, updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(telegramId, state, JSON.stringify(data ?? {}))
    .run();
}

export async function clearConversation(db, telegramId) {
  await db
    .prepare("DELETE FROM conversation_state WHERE telegram_id = ?")
    .bind(telegramId)
    .run();
}

// ---- subscriptions ----------------------------------------------------------

export async function getSubscription(db, telegramId) {
  return db
    .prepare("SELECT telegram_id, plan, expires_at, updated_at FROM subscriptions WHERE telegram_id = ?")
    .bind(telegramId)
    .first();
}

export async function upsertSubscription(db, telegramId, plan, expiresAt) {
  await db
    .prepare(
      `INSERT INTO subscriptions (telegram_id, plan, expires_at, updated_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(telegram_id) DO UPDATE SET plan = excluded.plan,
         expires_at = excluded.expires_at, updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(telegramId, plan, expiresAt)
    .run();
}

/** Force approved status (used when a paid subscription is activated). */
export async function ensureApprovedUser(db, target, admin) {
  await db
    .prepare(
      `INSERT INTO approved_users (telegram_id, status, added_by)
       VALUES (?, 'approved', ?)
       ON CONFLICT(telegram_id) DO UPDATE SET status = 'approved',
         added_by = excluded.added_by, updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(target, admin)
    .run();
}

/** Links created in the current calendar month (UTC, matches created_at). */
export async function countLinksThisMonth(db, telegramId) {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM links
       WHERE telegram_id = ? AND strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')`,
    )
    .bind(telegramId)
    .first();
  return row ? row.n : 0;
}

/**
 * Monthly subscriptions of approved users whose expiry date is inside the
 * reminder window (yesterday .. +3 days, UTC). Exact reminder days are
 * picked in JS (selectReminders) so the rule stays unit-testable.
 */
export async function listSubscriptionsForReminders(db) {
  const { results } = await db
    .prepare(
      `SELECT s.telegram_id, s.plan, s.expires_at, s.updated_at
       FROM subscriptions s
       JOIN approved_users u ON u.telegram_id = s.telegram_id AND u.status = 'approved'
       WHERE s.expires_at IS NOT NULL AND s.plan IN ('starter', 'pro')
         AND date(s.expires_at) BETWEEN date('now', '-1 day') AND date('now', '+3 days')`,
    )
    .all();
  return results;
}

// ---- analytics --------------------------------------------------------------
// link_events is created lazily so no manual D1 migration is needed.

let analyticsReady = null;
function ensureAnalyticsTable(db) {
  if (!analyticsReady) {
    analyticsReady = (async () => {
      await db.prepare(
        `CREATE TABLE IF NOT EXISTS link_events (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           link_id INTEGER NOT NULL,
           kind TEXT NOT NULL CHECK (kind IN ('click', 'unlock')),
           created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
         )`,
      ).run();
      await db.prepare(
        "CREATE INDEX IF NOT EXISTS idx_link_events_link_kind ON link_events (link_id, kind)",
      ).run();
    })().catch((err) => {
      analyticsReady = null;
      throw err;
    });
  }
  return analyticsReady;
}

/** Best-effort: analytics must never break the gate flow. */
export async function recordLinkEvent(db, linkId, kind) {
  try {
    await ensureAnalyticsTable(db);
    await db.prepare("INSERT INTO link_events (link_id, kind) VALUES (?, ?)").bind(linkId, kind).run();
  } catch (err) {
    console.error(`analytics record failed: ${err}`);
  }
}

export async function getUserAnalytics(db, telegramId) {
  const empty = { clicks: 0, unlocks: 0, clicks_24h: 0, unlocks_24h: 0, clicks_7d: 0, unlocks_7d: 0, top: [] };
  try {
    await ensureAnalyticsTable(db);
  } catch {
    return empty;
  }
  const totals = await db.prepare(
    `SELECT
       COALESCE(SUM(e.kind = 'click'), 0) AS clicks,
       COALESCE(SUM(e.kind = 'unlock'), 0) AS unlocks,
       COALESCE(SUM(e.kind = 'click' AND e.created_at >= datetime('now', '-1 day')), 0) AS clicks_24h,
       COALESCE(SUM(e.kind = 'unlock' AND e.created_at >= datetime('now', '-1 day')), 0) AS unlocks_24h,
       COALESCE(SUM(e.kind = 'click' AND e.created_at >= datetime('now', '-7 days')), 0) AS clicks_7d,
       COALESCE(SUM(e.kind = 'unlock' AND e.created_at >= datetime('now', '-7 days')), 0) AS unlocks_7d
     FROM link_events e JOIN links l ON l.id = e.link_id
     WHERE l.telegram_id = ?`,
  ).bind(telegramId).first();
  const { results: top } = await db.prepare(
    `SELECT l.id AS id,
       COALESCE(SUM(e.kind = 'click'), 0) AS clicks,
       COALESCE(SUM(e.kind = 'unlock'), 0) AS unlocks
     FROM links l LEFT JOIN link_events e ON e.link_id = l.id
     WHERE l.telegram_id = ?
     GROUP BY l.id
     ORDER BY clicks DESC, unlocks DESC, l.id DESC
     LIMIT 5`,
  ).bind(telegramId).all();
  return { ...(totals ?? empty), top: top ?? [] };
}

// ---- user customization settings (Pro/Lifetime) -----------------------------
// user_settings is created lazily so no manual D1 migration is needed.

let settingsReady = null;
function ensureSettingsTable(db) {
  if (!settingsReady) {
    settingsReady = db.prepare(
      `CREATE TABLE IF NOT EXISTS user_settings (
         telegram_id INTEGER PRIMARY KEY,
         theme TEXT,
         channel_name TEXT,
         button_text TEXT,
         timer_seconds INTEGER,
         updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
       )`,
    ).run().catch((err) => {
      settingsReady = null;
      throw err;
    });
  }
  return settingsReady;
}

export async function getUserSettings(db, telegramId) {
  try {
    await ensureSettingsTable(db);
  } catch {
    return null;
  }
  return db
    .prepare("SELECT telegram_id, theme, channel_name, button_text, timer_seconds FROM user_settings WHERE telegram_id = ?")
    .bind(telegramId)
    .first();
}

const SETTING_FIELDS = ["theme", "channel_name", "button_text", "timer_seconds"];

export async function setUserSetting(db, telegramId, field, value) {
  if (!SETTING_FIELDS.includes(field)) return false;
  await ensureSettingsTable(db);
  const res = await db
    .prepare(
      `INSERT INTO user_settings (telegram_id, ${field}) VALUES (?, ?)
       ON CONFLICT(telegram_id) DO UPDATE SET ${field} = excluded.${field},
         updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(telegramId, value)
    .run();
  return Boolean(res.meta && res.meta.changes === 1);
}

export async function resetUserSettings(db, telegramId) {
  await ensureSettingsTable(db);
  await db.prepare("DELETE FROM user_settings WHERE telegram_id = ?").bind(telegramId).run();
}
