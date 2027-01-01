import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  validateUrl,
  parseTelegramId,
  signGateToken,
  verifyGateToken,
  gateTimerState,
  timingSafeEqual,
  PLANS,
  canCreateLink,
  computeExpiry,
  isSubscriptionActive,
  reminderDaysLeft,
  selectReminders,
  paymentReminderText,
} from "../src/lib.js";
import worker, { handleRequest, handleScheduled } from "../src/index.js";

// ---------------------------------------------------------------------------
// In-memory fake D1: implements just the queries src/db.js issues.
// ---------------------------------------------------------------------------
class FakeStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql.replace(/\s+/g, " ").trim();
    this.params = [];
  }
  bind(...params) {
    this.params = params;
    return this;
  }
  async first() {
    const rows = this.db.query(this.sql, this.params);
    return rows.length ? rows[0] : null;
  }
  async all() {
    return { results: this.db.query(this.sql, this.params) };
  }
  async run() {
    return this.db.execute(this.sql, this.params);
  }
}

class FakeD1 {
  constructor() {
    this.links = [];
    this.users = new Map(); // telegram_id -> row
    this.prefs = new Map();
    this.conv = new Map();
    this.subs = new Map(); // telegram_id -> subscription row
    this.events = []; // {link_id, kind}
    this.settings = new Map(); // telegram_id -> user_settings row
    this.seq = 0;
  }
  prepare(sql) {
    return new FakeStatement(this, sql);
  }
  seedLink(telegram_id, open_url, unlock_url, created_at) {
    const id = ++this.seq;
    const now = new Date().toISOString().slice(0, 19).replace("T", " ");
    this.links.push({ id, telegram_id, open_url, unlock_url, created_at: created_at ?? now });
    return id;
  }
  seedSub(telegram_id, plan, expires_at) {
    this.subs.set(telegram_id, {
      telegram_id, plan, expires_at,
      updated_at: "2026-01-01 00:00:00",
    });
  }
  authorized(id) {
    return this.users.get(id)?.status === "approved";
  }
  query(sql, p) {
    if (sql.startsWith("SELECT status FROM approved_users")) {
      const u = this.users.get(p[0]);
      return u ? [{ status: u.status }] : [];
    }
    if (sql.includes("strftime('%Y-%m', created_at)")) {
      const ym = new Date().toISOString().slice(0, 7);
      return [{ n: this.links.filter((l) => l.telegram_id === p[0] && l.created_at.startsWith(ym)).length }];
    }
    if (sql.includes("FROM subscriptions s")) {
      return [...this.subs.values()]
        .filter((sub) => sub.expires_at && this.authorized(sub.telegram_id))
        .map((sub) => ({ ...sub }));
    }
    if (sql.startsWith("SELECT telegram_id, plan, expires_at, updated_at FROM subscriptions")) {
      const sub = this.subs.get(p[0]);
      return sub ? [{ ...sub }] : [];
    }
    if (sql.startsWith("SELECT COUNT(*) AS n FROM links WHERE telegram_id")) {
      return [{ n: this.links.filter((l) => l.telegram_id === p[0]).length }];
    }
    if (sql.startsWith("SELECT COUNT(*) AS n FROM approved_users u WHERE")) {
      const m = sql.match(/u\.status = '(\w+)'/);
      const rows = [...this.users.values()].filter((u) => !m || u.status === m[1]);
      return [{ n: rows.length }];
    }
    if (sql.includes("AS link_count") && sql.includes("FROM approved_users u")) {
      const m = sql.match(/u\.status = '(\w+)'/);
      const [limit, offset] = p;
      return [...this.users.values()]
        .filter((u) => !m || u.status === m[1])
        .sort((a, b) => b.telegram_id - a.telegram_id)
        .slice(offset, offset + limit)
        .map((u) => ({
          ...u,
          link_count: this.links.filter((l) => l.telegram_id === u.telegram_id).length,
        }));
    }
    if (sql.startsWith("SELECT * FROM approved_users WHERE telegram_id")) {
      const u = this.users.get(p[0]);
      return u ? [{ ...u }] : [];
    }
    if (sql.includes("MIN(id) AS first_id")) {
      const mine = this.links.filter((l) => l.telegram_id === p[0]);
      return [{
        n: mine.length,
        first_id: mine.length ? Math.min(...mine.map((l) => l.id)) : null,
        last_id: mine.length ? Math.max(...mine.map((l) => l.id)) : null,
        last_created: mine.length ? mine[mine.length - 1].created_at : null,
      }];
    }
    if (sql.startsWith("SELECT saved_open_url FROM user_prefs")) {
      return this.prefs.has(p[0]) ? [{ saved_open_url: this.prefs.get(p[0]) }] : [];
    }
    if (sql.startsWith("SELECT status, COUNT(*) AS n FROM approved_users GROUP BY")) {
      const counts = {};
      for (const u of this.users.values()) counts[u.status] = (counts[u.status] ?? 0) + 1;
      return Object.entries(counts).map(([status, n]) => ({ status, n }));
    }
    if (sql.includes("COUNT(DISTINCT telegram_id) AS creators")) {
      return [{
        total: this.links.length,
        creators: new Set(this.links.map((l) => l.telegram_id)).size,
        last_id: this.links.length ? Math.max(...this.links.map((l) => l.id)) : 0,
        last_day: 0,
      }];
    }
    if (sql.includes("telegram_id NOT IN")) {
      const adminId = p[0];
      return [{
        n: this.links.filter((l) => l.telegram_id !== adminId && !this.authorized(l.telegram_id)).length,
      }];
    }
    if (sql.startsWith("SELECT id, telegram_id, open_url, unlock_url FROM links WHERE id")) {
      const l = this.links.find((x) => x.id === p[0]);
      return l ? [{ id: l.id, telegram_id: l.telegram_id, open_url: l.open_url, unlock_url: l.unlock_url }] : [];
    }
    if (sql.startsWith("SELECT telegram_id, theme, channel_name, button_text, timer_seconds FROM user_settings")) {
      const row = this.settings.get(p[0]);
      return row ? [{ ...row }] : [];
    }
    if (sql.startsWith("SELECT * FROM links WHERE id = ? AND telegram_id")) {
      const l = this.links.find((x) => x.id === p[0] && x.telegram_id === p[1]);
      return l ? [{ ...l }] : [];
    }
    if (sql.startsWith("SELECT * FROM links WHERE telegram_id")) {
      const [uid, limit, offset] = p;
      return this.links
        .filter((l) => l.telegram_id === uid)
        .sort((a, b) => b.id - a.id)
        .slice(offset, offset + limit)
        .map((l) => ({ ...l }));
    }
    if (sql.startsWith("SELECT open_url FROM links WHERE telegram_id")) {
      const mine = this.links.filter((l) => l.telegram_id === p[0]).sort((a, b) => b.id - a.id);
      return mine.length ? [{ open_url: mine[0].open_url }] : [];
    }
    if (sql.startsWith("SELECT COUNT(*) AS n FROM links")) {
      return [{ n: this.links.length }];
    }
    if (sql.startsWith("SELECT * FROM links ORDER BY id DESC")) {
      const [limit, offset] = p;
      return [...this.links].sort((a, b) => b.id - a.id).slice(offset, offset + limit).map((l) => ({ ...l }));
    }
    if (sql.startsWith("SELECT state, data FROM conversation_state")) {
      const c = this.conv.get(p[0]);
      return c ? [{ state: c.state, data: c.data }] : [];
    }
    if (sql.includes("FROM link_events e JOIN links")) {
      const mine = this.events.filter((e) => this.links.some((l) => l.id === e.link_id && l.telegram_id === p[0]));
      const c = mine.filter((e) => e.kind === "click").length;
      const u = mine.filter((e) => e.kind === "unlock").length;
      return [{ clicks: c, unlocks: u, clicks_24h: c, unlocks_24h: u, clicks_7d: c, unlocks_7d: u }];
    }
    if (sql.includes("LEFT JOIN link_events")) {
      return this.links.filter((l) => l.telegram_id === p[0]).map((l) => ({
        id: l.id,
        clicks: this.events.filter((e) => e.link_id === l.id && e.kind === "click").length,
        unlocks: this.events.filter((e) => e.link_id === l.id && e.kind === "unlock").length,
      })).sort((a, b) => b.clicks - a.clicks).slice(0, 5);
    }
    throw new Error("FakeD1: unhandled query: " + sql);
  }
  execute(sql, p) {
    const done = (changes, last_row_id = 0) => ({ meta: { changes, last_row_id } });
    if (sql.startsWith("INSERT INTO approved_users")) {
      const status = sql.includes("'banned'") ? "banned" : "approved";
      this.users.set(p[0], {
        telegram_id: p[0], status,
        added_at: "2026-12-28 00:00:00", updated_at: "2026-12-28 00:00:00",
        added_by: p[1],
      });
      return done(1);
    }
    if (sql.startsWith("UPDATE approved_users SET status")) {
      const status = sql.match(/status = '(\w+)'/)[1];
      const target = p[p.length - 1];
      const u = this.users.get(target);
      if (!u) return done(0);
      u.status = status;
      if (sql.includes("added_by")) u.added_by = p[0];
      return done(1);
    }
    if (sql.startsWith("INSERT INTO subscriptions")) {
      this.subs.set(p[0], {
        telegram_id: p[0], plan: p[1], expires_at: p[2],
        updated_at: new Date().toISOString().slice(0, 19).replace("T", " "),
      });
      return done(1);
    }
    if (sql.startsWith("INSERT INTO links")) {
      const [uid, open_url, unlock_url] = p;
      if (sql.includes("EXISTS") && !this.authorized(uid)) return done(0);
      const id = this.seedLink(uid, open_url, unlock_url);
      return done(1, id);
    }
    if (sql.startsWith("UPDATE links SET")) {
      const field = sql.includes("open_url = ?") ? "open_url" : "unlock_url";
      const [value, id, uid] = p;
      if (sql.includes("EXISTS") && !this.authorized(uid)) return done(0);
      const l = this.links.find((x) => x.id === id && x.telegram_id === uid);
      if (!l) return done(0);
      l[field] = value;
      return done(1);
    }
    if (sql.startsWith("DELETE FROM links")) {
      const [id, uid] = p;
      if (sql.includes("EXISTS") && !this.authorized(uid)) return done(0);
      const before = this.links.length;
      this.links = this.links.filter((x) => !(x.id === id && x.telegram_id === uid));
      return done(before - this.links.length);
    }
    if (sql.startsWith("INSERT INTO user_prefs")) {
      const [uid, url] = p;
      if (sql.includes("EXISTS") && !this.authorized(uid)) return done(0);
      this.prefs.set(uid, url);
      return done(1);
    }
    if (sql.startsWith("INSERT INTO conversation_state")) {
      this.conv.set(p[0], { state: p[1], data: p[2] });
      return done(1);
    }
    if (sql.startsWith("DELETE FROM conversation_state")) {
      return done(this.conv.delete(p[0]) ? 1 : 0);
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS link_events") || sql.startsWith("CREATE INDEX IF NOT EXISTS idx_link_events")) {
      return done(0);
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS user_settings")) {
      return done(0);
    }
    if (sql.startsWith("INSERT INTO user_settings")) {
      const field = sql.match(/\(telegram_id, (\w+)\)/)[1];
      const row = this.settings.get(p[0]) ?? {
        telegram_id: p[0], theme: null, channel_name: null, button_text: null, timer_seconds: null,
      };
      row[field] = p[1];
      this.settings.set(p[0], row);
      return done(1);
    }
    if (sql.startsWith("DELETE FROM user_settings")) {
      return done(this.settings.delete(p[0]) ? 1 : 0);
    }
    if (sql.startsWith("INSERT INTO link_events")) {
      this.events.push({ link_id: p[0], kind: p[1] });
      return done(1);
    }
    throw new Error("FakeD1: unhandled execute: " + sql);
  }
}

// ---------------------------------------------------------------------------
// Telegram API fetch mock
// ---------------------------------------------------------------------------
let tgCalls;
beforeEach(() => {
  tgCalls = [];
  globalThis.fetch = async (url, opts) => {
    const method = String(url).split("/").pop();
    tgCalls.push({ method, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ ok: true, result: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
});

const ADMIN = 111;
const USER = 222;
const STRANGER = 333;

function makeEnv(db, extra = {}) {
  return {
    DB: db,
    BOT_TOKEN: "test-token",
    ADMIN_ID: String(ADMIN),
    WEBHOOK_SECRET: "wh-secret",
    TOKEN_SECRET: "token-secret",
    FRONTEND_BASE_URL: "https://link.kodez.dev",
    GATE_TIMER_SECONDS: "30",
    ...extra,
  };
}

function msgUpdate(userId, text) {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      from: { id: userId },
      chat: { id: userId, type: "private" },
      text,
    },
  };
}
function cbUpdate(userId, data) {
  return {
    update_id: 2,
    callback_query: {
      id: "cb1",
      from: { id: userId },
      data,
      message: { message_id: 20, chat: { id: userId, type: "private" } },
    },
  };
}
async function webhook(env, update, secret = "wh-secret") {
  return handleRequest(
    new Request("https://link.kodez.dev/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": secret,
      },
      body: JSON.stringify(update),
    }),
    env,
  );
}
/** /adduser now shows a plan picker; tap a choice (default approve-only). */
async function addUser(env, id, choice = "none") {
  await webhook(env, msgUpdate(ADMIN, `/adduser ${id}`));
  await webhook(env, cbUpdate(ADMIN, `adm:addplan:${id}:${choice}`));
}
function sentTexts() {
  return tgCalls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText")
    .map((c) => c.body.text);
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
test("validateUrl parity with original bot", () => {
  assert.equal(validateUrl("https://example.com/x?y=1").url, "https://example.com/x?y=1");
  assert.ok(validateUrl("javascript:alert(1)").error);
  assert.ok(validateUrl("ftp://example.com").error);
  assert.ok(validateUrl("https://exa mple.com").error);
  assert.ok(validateUrl("https://example.com/<script>").error);
  assert.ok(validateUrl("").error);
  assert.ok(validateUrl("https://" + "a".repeat(2050) + ".com").error);
  assert.ok(validateUrl("notaurl").error);
});

test("parseTelegramId", () => {
  assert.equal(parseTelegramId("123456789"), 123456789);
  assert.equal(parseTelegramId(" 42 "), 42);
  assert.equal(parseTelegramId("0"), null);
  assert.equal(parseTelegramId("-5"), null);
  assert.equal(parseTelegramId("@username"), null);
  assert.equal(parseTelegramId("12a"), null);
});

test("timingSafeEqual", () => {
  assert.ok(timingSafeEqual("abc", "abc"));
  assert.ok(!timingSafeEqual("abc", "abd"));
  assert.ok(!timingSafeEqual("abc", "abcd"));
  assert.ok(!timingSafeEqual("", "a"));
});

test("gate token sign/verify + timer", async () => {
  const now = 1_700_000_000;
  const token = await signGateToken("s3cret", 7, now);
  const ok = await verifyGateToken("s3cret", token, 7, now + 10);
  assert.equal(ok.ok, true);
  assert.equal(gateTimerState(ok.payload, now + 10, 30).unlocked, false);
  assert.equal(gateTimerState(ok.payload, now + 10, 30).retryAfterSeconds, 20);
  assert.equal(gateTimerState(ok.payload, now + 30, 30).unlocked, true);

  assert.equal((await verifyGateToken("wrong", token, 7, now)).reason, "bad_signature");
  assert.equal((await verifyGateToken("s3cret", token, 8, now)).reason, "wrong_link");
  assert.equal((await verifyGateToken("s3cret", token, 7, now + 7200)).reason, "expired");
  assert.equal((await verifyGateToken("s3cret", "garbage", 7, now)).reason, "malformed");
  const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
  assert.equal((await verifyGateToken("s3cret", tampered, 7, now)).ok, false);
});

// ---------------------------------------------------------------------------
// Public gate API
// ---------------------------------------------------------------------------
test("health + gate page + landing", async () => {
  const env = makeEnv(new FakeD1());
  const health = await handleRequest(new Request("https://x/health"), env);
  assert.deepEqual(await health.json(), { status: "ok" });

  const gate = await handleRequest(new Request("https://x/?id=1"), env);
  const gateHtml = await gate.text();
  assert.match(gateHtml, /UNLOCK/);
  assert.match(gateHtml, /Secure Content Gate/i);
  assert.match(gateHtml, /aria-live/);
  assert.match(gateHtml, /prefers-reduced-motion/);
  assert.match(gateHtml, /manifest\.webmanifest/);
  // No bot link / sign-in anywhere in the public frontend (private bot).
  assert.doesNotMatch(gateHtml, /t\.me\/|Sign In|BOT_USERNAME/);
  // No external CDN/font dependencies.
  assert.doesNotMatch(gateHtml, /(src|href)="https?:\/\//);
  const landing = await handleRequest(new Request("https://x/"), env);
  const landingHtml = await landing.text();
  assert.match(landingHtml, /There's no/);
  assert.match(landingHtml, /private link gateway/);
  assert.doesNotMatch(landingHtml, /t\.me\/|Sign In|BOT_USERNAME|How it works/);
  // Dancing-cat GIF centered on landing; reduced-motion gets the still.
  assert.match(landingHtml, /https:\/\/media\.giphy\.com\/media\/gXXFrjHFJIMoqKr8UT\/200w\.gif/);
  assert.match(landingHtml, /media="\(prefers-reduced-motion: reduce\)" srcset="https:\/\/media\.giphy\.com\/media\/gXXFrjHFJIMoqKr8UT\/200w_s\.gif"/);
  assert.match(landingHtml, /alt="A cat dancing"/);
  // The GIF host is the ONLY external asset allowed anywhere on the landing.
  for (const m of landingHtml.matchAll(/(?:src|srcset|href)="(https?:\/\/[^"]+)"/g)) {
    assert.ok(m[1].startsWith("https://media.giphy.com/") || m[1].startsWith("https://link.kodez.dev"), `unexpected external URL: ${m[1]}`);
  }
  // CSP permits exactly that one image host.
  assert.match(landing.headers.get("content-security-policy"), /img-src data: 'self' https:\/\/media\.giphy\.com;/);
});

test("config never leaks unlockUrl; unlock enforces server timer", async () => {
  const db = new FakeD1();
  const id = db.seedLink(USER, "https://open.example/a", "https://secret.example/b");
  const env = makeEnv(db);

  const res = await handleRequest(new Request(`https://x/api/config/${id}`), env);
  assert.equal(res.status, 200);
  const cfg = await res.json();
  assert.equal(cfg.openLinkUrl, "https://open.example/a");
  assert.equal(cfg.unlockUrl, undefined);
  assert.ok(cfg.sessionToken);
  assert.equal(cfg.timer.duration, 30);
  assert.ok(!JSON.stringify(cfg).includes("secret.example"));

  // Too early -> 403 with retryAfterSeconds
  const early = await handleRequest(
    new Request(`https://x/api/unlock/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: cfg.sessionToken }),
    }),
    env,
  );
  assert.equal(early.status, 403);
  const earlyBody = await early.json();
  assert.ok(earlyBody.retryAfterSeconds > 0 && earlyBody.retryAfterSeconds <= 30);
  assert.equal(earlyBody.unlockUrl, undefined);

  // Bad token -> 401
  const bad = await handleRequest(
    new Request(`https://x/api/unlock/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "nope.nope" }),
    }),
    env,
  );
  assert.equal(bad.status, 401);

  // Timer elapsed (0s gate) -> unlock URL released
  const env0 = makeEnv(db, { GATE_TIMER_SECONDS: "0" });
  const cfg0 = await (await handleRequest(new Request(`https://x/api/config/${id}`), env0)).json();
  const unlocked = await handleRequest(
    new Request(`https://x/api/unlock/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: cfg0.sessionToken }),
    }),
    env0,
  );
  assert.equal(unlocked.status, 200);
  assert.equal((await unlocked.json()).unlockUrl, "https://secret.example/b");

  // Unknown id -> 404
  const missing = await handleRequest(new Request("https://x/api/config/999"), env);
  assert.equal(missing.status, 404);
});

// ---------------------------------------------------------------------------
// Telegram webhook
// ---------------------------------------------------------------------------
test("webhook rejects wrong secret", async () => {
  const env = makeEnv(new FakeD1());
  const res = await webhook(env, msgUpdate(ADMIN, "/start"), "wrong");
  assert.equal(res.status, 403);
  assert.equal(tgCalls.length, 0);
});

test("unauthorized user is restricted; admin approves; user creates link", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);

  await webhook(env, msgUpdate(STRANGER, "/start"));
  assert.match(sentTexts().at(-1), /Access Restricted/);

  // Non-admin cannot use admin commands
  tgCalls = [];
  await webhook(env, msgUpdate(USER, `/adduser ${USER}`));
  assert.match(sentTexts().at(-1), /restricted to the administrator/);
  assert.equal(db.users.size, 0);

  // Admin approves USER
  tgCalls = [];
  await webhook(env, msgUpdate(ADMIN, `/adduser ${USER}`));
  assert.match(sentTexts().at(-1), /Choose a plan/);
  assert.equal(db.users.has(USER), false); // nothing granted before the tap
  const picker = tgCalls.at(-1).body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.deepEqual(picker.slice(0, 4), [
    `adm:addplan:${USER}:starter`, `adm:addplan:${USER}:pro`,
    `adm:addplan:${USER}:lifetime`, `adm:addplan:${USER}:none`,
  ]);
  await webhook(env, cbUpdate(ADMIN, `adm:addplan:${USER}:none`));
  assert.match(sentTexts().at(-1), /approved/);
  assert.equal(db.users.get(USER).status, "approved");
  assert.equal(db.subs.has(USER), false);

  // USER creates a link through the conversation (needs a subscription)
  await webhook(env, msgUpdate(ADMIN, `/activate ${USER} starter`));
  await webhook(env, cbUpdate(USER, "create_new"));
  await webhook(env, msgUpdate(USER, "https://open.example/step1"));
  await webhook(env, msgUpdate(USER, "https://unlock.example/final"));
  assert.match(sentTexts().at(-1), /Link created/);
  assert.match(sentTexts().at(-1), /link\.kodez\.dev\/\?id=1/);
  assert.equal(db.links.length, 1);
  assert.equal(db.prefs.get(USER), "https://open.example/step1");

  // Invalid URL is rejected mid-conversation
  await webhook(env, cbUpdate(USER, "create_new"));
  await webhook(env, msgUpdate(USER, "javascript:alert(1)"));
  assert.match(sentTexts().at(-1), /Only http/);
  await webhook(env, cbUpdate(USER, "cancel"));
});

test("removed user loses bot access but public link keeps working; re-add restores", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);
  await addUser(env, USER);
  await webhook(env, msgUpdate(ADMIN, `/activate ${USER} pro`));
  await webhook(env, cbUpdate(USER, "create_new"));
  await webhook(env, msgUpdate(USER, "https://open.example/a"));
  await webhook(env, msgUpdate(USER, "https://unlock.example/b"));
  assert.equal(db.links.length, 1);

  await webhook(env, msgUpdate(ADMIN, `/removeuser ${USER}`));
  tgCalls = [];
  await webhook(env, msgUpdate(USER, "/start"));
  assert.match(sentTexts().at(-1), /Access Restricted/);

  // Public gate still serves the link
  const cfg = await handleRequest(new Request("https://x/api/config/1"), env);
  assert.equal(cfg.status, 200);

  // Re-approve restores access to existing links
  await addUser(env, USER);
  assert.match(sentTexts().at(-1), /re-approved/);
  await webhook(env, cbUpdate(USER, "my_links"));
  assert.match(sentTexts().at(-1), /Your Links/);
});

test("ban/unban flow and owner protection", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);
  await webhook(env, msgUpdate(ADMIN, `/ban ${STRANGER}`));
  assert.match(sentTexts().at(-1), /pre-emptive ban/);
  await webhook(env, msgUpdate(ADMIN, `/adduser ${STRANGER}`));
  assert.match(sentTexts().at(-1), /banned\. Use \/unban first/);
  await webhook(env, msgUpdate(ADMIN, `/unban ${STRANGER}`));
  assert.match(sentTexts().at(-1), /Ban lifted/);
  await addUser(env, STRANGER);
  assert.match(sentTexts().at(-1), /re-approved|approved/);

  await webhook(env, msgUpdate(ADMIN, `/ban ${ADMIN}`));
  assert.match(sentTexts().at(-1), /owner account/);
  await webhook(env, msgUpdate(ADMIN, `/removeuser ${ADMIN}`));
  assert.match(sentTexts().at(-1), /owner account/);
});

test("edit/delete enforce ownership", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);
  await addUser(env, USER);
  await webhook(env, msgUpdate(ADMIN, `/activate ${USER} pro`));
  await addUser(env, STRANGER);
  const id = db.seedLink(USER, "https://open.example/a", "https://unlock.example/b");

  // Stranger (approved, but not owner) cannot edit USER's link
  await webhook(env, cbUpdate(STRANGER, "edit_link"));
  await webhook(env, msgUpdate(STRANGER, String(id)));
  assert.match(sentTexts().at(-1), /don't own it/);
  await webhook(env, cbUpdate(STRANGER, "cancel"));

  // Owner edits unlock URL
  await webhook(env, cbUpdate(USER, "edit_link"));
  await webhook(env, msgUpdate(USER, String(id)));
  await webhook(env, cbUpdate(USER, "edit_unlock"));
  await webhook(env, msgUpdate(USER, "https://unlock.example/new"));
  assert.match(sentTexts().at(-1), /Updated/);
  assert.equal(db.links[0].unlock_url, "https://unlock.example/new");

  // Owner deletes; ID is not reused for the next link
  await webhook(env, cbUpdate(USER, "delete_link"));
  await webhook(env, msgUpdate(USER, String(id)));
  await webhook(env, cbUpdate(USER, "delete_confirm"));
  assert.match(sentTexts().at(-1), /deleted/);
  assert.equal(db.links.length, 0);
  await webhook(env, cbUpdate(USER, "create_new"));
  await webhook(env, msgUpdate(USER, "https://open.example/c"));
  await webhook(env, msgUpdate(USER, "https://unlock.example/d"));
  assert.equal(db.links[0].id, id + 1);
});

test("admin stats/users/alllinks render", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);
  await addUser(env, USER);
  db.seedLink(USER, "https://open.example/a", "https://unlock.example/b");
  await webhook(env, msgUpdate(ADMIN, "/stats"));
  assert.match(sentTexts().at(-1), /System Statistics/);
  await webhook(env, msgUpdate(ADMIN, "/users all"));
  assert.match(sentTexts().at(-1), /All users/);
  await webhook(env, msgUpdate(ADMIN, "/alllinks"));
  assert.match(sentTexts().at(-1), /All links/);
  await webhook(env, msgUpdate(ADMIN, `/userinfo ${USER}`));
  assert.match(sentTexts().at(-1), /approved/);
});

test("group chats are ignored", async () => {
  const env = makeEnv(new FakeD1());
  const update = msgUpdate(ADMIN, "/start");
  update.message.chat.type = "supergroup";
  await webhook(env, update);
  assert.equal(tgCalls.length, 0);
});

test("favicon + manifest routes", async () => {
  const env = makeEnv(new FakeD1());
  const fav = await handleRequest(new Request("https://x/favicon.svg"), env);
  assert.equal(fav.status, 200);
  assert.match(fav.headers.get("content-type"), /image\/svg\+xml/);
  assert.match(await fav.text(), /<svg/);

  const man = await handleRequest(new Request("https://x/manifest.webmanifest"), env);
  assert.equal(man.status, 200);
  assert.match(man.headers.get("content-type"), /manifest\+json/);
  const manifest = await man.json();
  assert.equal(manifest.name, "Link Unlock");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.icons[0].src, "/favicon.svg");
});

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------
test("plan catalogue + expiry maths", () => {
  assert.equal(PLANS.starter.price, 490);
  assert.equal(PLANS.starter.monthlyLimit, 200);
  assert.equal(PLANS.pro.price, 990);
  assert.equal(PLANS.pro.monthlyLimit, null);
  assert.equal(PLANS.lifetime.price, 9900);

  const now = Date.parse("2026-12-29T00:00:00Z");
  assert.equal(computeExpiry("starter", now), "2027-01-28 00:00:00");
  assert.equal(computeExpiry("lifetime", now), null);
  // Renewal extends from a future expiry; expired restarts from now.
  assert.equal(
    computeExpiry("pro", now, { plan: "pro", expires_at: "2027-01-10 00:00:00" }),
    "2027-02-09 00:00:00",
  );
  assert.equal(
    computeExpiry("pro", now, { plan: "pro", expires_at: "2026-12-01 00:00:00" }),
    "2027-01-28 00:00:00",
  );
  // Lifetime is never downgraded.
  assert.equal(computeExpiry("starter", now, { plan: "lifetime", expires_at: null }), null);

  assert.ok(isSubscriptionActive({ plan: "lifetime", expires_at: null }, now));
  assert.ok(isSubscriptionActive({ plan: "pro", expires_at: "2027-01-01 00:00:00" }, now));
  assert.ok(!isSubscriptionActive({ plan: "pro", expires_at: "2026-12-01 00:00:00" }, now));
  assert.ok(!isSubscriptionActive(null, now));
});

test("canCreateLink enforcement verdicts", () => {
  const now = Date.parse("2026-12-29T00:00:00Z");
  assert.deepEqual(canCreateLink({ isAdmin: true, sub: null, linksThisMonth: 999, nowMs: now }), { ok: true });
  assert.equal(canCreateLink({ isAdmin: false, sub: null, linksThisMonth: 0, nowMs: now }).reason, "no_subscription");
  const expired = { plan: "starter", expires_at: "2026-12-01 00:00:00" };
  assert.equal(canCreateLink({ isAdmin: false, sub: expired, linksThisMonth: 0, nowMs: now }).reason, "expired");
  const starter = { plan: "starter", expires_at: "2027-01-28 00:00:00" };
  assert.ok(canCreateLink({ isAdmin: false, sub: starter, linksThisMonth: 199, nowMs: now }).ok);
  assert.equal(canCreateLink({ isAdmin: false, sub: starter, linksThisMonth: 200, nowMs: now }).reason, "monthly_limit");
  const pro = { plan: "pro", expires_at: "2027-01-28 00:00:00" };
  assert.ok(canCreateLink({ isAdmin: false, sub: pro, linksThisMonth: 100000, nowMs: now }).ok);
});

function photoUpdate(userId) {
  return {
    update_id: 3,
    message: {
      message_id: 30,
      from: { id: userId, username: "buyer" },
      chat: { id: userId, type: "private" },
      photo: [{ file_id: "small" }, { file_id: "big-slip" }],
    },
  };
}

test("buy flow: plans -> slip photo -> admin approve activates + approves", async () => {
  const db = new FakeD1();
  const env = makeEnv(db, { PAYMENT_DETAILS: "Bank: Test\nAcc: 123" });

  await webhook(env, msgUpdate(STRANGER, "/plans"));
  assert.match(sentTexts().at(-1), /Starter — Rs\. 490/);
  assert.match(sentTexts().at(-1), /Lifetime — Rs\. 9,900/);

  await webhook(env, cbUpdate(STRANGER, "plan:starter"));
  assert.match(sentTexts().at(-1), /Acc: 123/);
  assert.match(sentTexts().at(-1), /payment slip/);

  tgCalls = [];
  await webhook(env, photoUpdate(STRANGER));
  const photo = tgCalls.find((c) => c.method === "sendPhoto");
  assert.ok(photo, "slip forwarded to admin");
  assert.equal(photo.body.chat_id, ADMIN);
  assert.equal(photo.body.photo, "big-slip");
  assert.match(photo.body.caption, new RegExp(String(STRANGER)));
  assert.match(photo.body.caption, /Starter/);
  const buttons = photo.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.deepEqual(buttons, [`pay:approve:${STRANGER}:starter`, `pay:reject:${STRANGER}:starter`]);
  assert.match(sentTexts().at(-1), /Slip received/);

  // Non-admin cannot approve their own payment.
  await webhook(env, cbUpdate(STRANGER, `pay:approve:${STRANGER}:starter`));
  assert.equal(db.subs.size, 0);

  await webhook(env, cbUpdate(ADMIN, `pay:approve:${STRANGER}:starter`));
  assert.equal(db.subs.get(STRANGER).plan, "starter");
  assert.ok(db.subs.get(STRANGER).expires_at);
  assert.equal(db.users.get(STRANGER).status, "approved");
  assert.ok(sentTexts().some((t) => /Starter plan activated/.test(t)));

  // Now they can create links.
  await webhook(env, cbUpdate(STRANGER, "create_new"));
  await webhook(env, msgUpdate(STRANGER, "https://open.example/a"));
  await webhook(env, msgUpdate(STRANGER, "https://unlock.example/b"));
  assert.match(sentTexts().at(-1), /Link created/);

  await webhook(env, msgUpdate(STRANGER, "/myplan"));
  assert.match(sentTexts().at(-1), /Starter/);
  assert.match(sentTexts().at(-1), /1 \/ 200/);
});

test("reject notifies user and grants nothing; missing PAYMENT_DETAILS fallback", async () => {
  const db = new FakeD1();
  const env = makeEnv(db); // no PAYMENT_DETAILS
  await webhook(env, cbUpdate(STRANGER, "plan:pro"));
  assert.match(sentTexts().at(-1), /contact the administrator/);
  await webhook(env, photoUpdate(STRANGER));
  await webhook(env, cbUpdate(ADMIN, `pay:reject:${STRANGER}:pro`));
  assert.equal(db.subs.size, 0);
  assert.equal(db.users.has(STRANGER), false);
  assert.ok(sentTexts().some((t) => /Payment not approved/.test(t)));
});

test("approved user without subscription cannot create; starter monthly cap; expired blocked", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);
  await addUser(env, USER);
  tgCalls = [];
  await webhook(env, cbUpdate(USER, "create_new"));
  assert.match(sentTexts().at(-1), /Subscription required/);
  const kb = tgCalls.at(-1).body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(kb.includes("plan:starter"));

  // Starter at the 200/month cap.
  await webhook(env, msgUpdate(ADMIN, `/activate ${USER} starter`));
  for (let i = 0; i < 200; i++) db.seedLink(USER, "https://o.example", "https://u.example");
  await webhook(env, cbUpdate(USER, "create_new"));
  assert.match(sentTexts().at(-1), /Monthly limit reached/);

  // Expired pro.
  db.seedSub(STRANGER, "pro", "2020-01-01 00:00:00");
  await addUser(env, STRANGER);
  await webhook(env, cbUpdate(STRANGER, "create_new"));
  assert.match(sentTexts().at(-1), /Subscription expired/);

  // Admin is exempt.
  await webhook(env, cbUpdate(ADMIN, "create_new"));
  assert.match(sentTexts().at(-1), /Step 1\/2/);
});

test("/activate and /plan admin commands; lifetime never expires", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);
  await webhook(env, msgUpdate(USER, `/activate ${USER} pro`));
  assert.match(sentTexts().at(-1), /restricted to the administrator/);
  await webhook(env, msgUpdate(ADMIN, `/activate ${USER} gold`));
  assert.match(sentTexts().at(-1), /Usage/);
  await webhook(env, msgUpdate(ADMIN, `/activate ${USER} lifetime`));
  assert.equal(db.subs.get(USER).expires_at, null);
  assert.equal(db.users.get(USER).status, "approved");
  await webhook(env, msgUpdate(ADMIN, `/plan ${USER}`));
  assert.match(sentTexts().at(-1), /Lifetime/);
  assert.match(sentTexts().at(-1), /never \(lifetime\)/);
  await webhook(env, msgUpdate(USER, "/myplan"));
  assert.match(sentTexts().at(-1), /unlimited/);
});

// ---------------------------------------------------------------------------
// Add user with plan selection + payment reminders
// ---------------------------------------------------------------------------
test("add user: plan picker activates subscription; button flow; already-approved extend", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);

  // Command flow: pick Starter -> approved + subscription + user notified.
  await webhook(env, msgUpdate(ADMIN, `/adduser ${USER}`));
  assert.match(sentTexts().at(-1), /Choose a plan/);
  // Non-admin cannot tap the picker.
  await webhook(env, cbUpdate(USER, `adm:addplan:${USER}:pro`));
  assert.equal(db.users.has(USER), false);
  assert.equal(db.subs.has(USER), false);

  tgCalls = [];
  await webhook(env, cbUpdate(ADMIN, `adm:addplan:${USER}:starter`));
  assert.match(sentTexts().at(-1), /approved with <b>Starter<\/b>/);
  assert.equal(db.users.get(USER).status, "approved");
  assert.equal(db.subs.get(USER).plan, "starter");
  assert.ok(db.subs.get(USER).expires_at);
  assert.ok(tgCalls.some((c) => c.body.chat_id === USER && /Starter plan activated/.test(c.body.text ?? "")));
  const firstExpiry = db.subs.get(USER).expires_at;

  // Double-tap does not extend twice.
  await webhook(env, cbUpdate(ADMIN, `adm:addplan:${USER}:starter`));
  assert.match(sentTexts().at(-1), /Already processed/);
  assert.equal(db.subs.get(USER).expires_at, firstExpiry);

  // Already approved: picker still offered, choosing Pro switches plan.
  await webhook(env, msgUpdate(ADMIN, `/adduser ${USER}`));
  assert.match(sentTexts().at(-1), /Already approved/);
  assert.match(sentTexts().at(-1), /Current plan: <b>Starter<\/b>/);
  await webhook(env, cbUpdate(ADMIN, `adm:addplan:${USER}:pro`));
  assert.match(sentTexts().at(-1), /plan updated with <b>Pro<\/b>/);
  assert.equal(db.subs.get(USER).plan, "pro");

  // Button flow: Add User -> send ID -> picker -> Lifetime.
  await webhook(env, cbUpdate(ADMIN, "adm:ask:add"));
  await webhook(env, msgUpdate(ADMIN, String(STRANGER)));
  assert.match(sentTexts().at(-1), /Choose a plan/);
  await webhook(env, cbUpdate(ADMIN, `adm:addplan:${STRANGER}:lifetime`));
  assert.match(sentTexts().at(-1), /approved with <b>Lifetime<\/b> \(lifetime\)/);
  assert.equal(db.subs.get(STRANGER).expires_at, null);
  assert.equal(db.users.get(STRANGER).status, "approved");

  // Owner and banned targets get no picker.
  await webhook(env, msgUpdate(ADMIN, `/adduser ${ADMIN}`));
  assert.match(sentTexts().at(-1), /owner account/);
  await webhook(env, msgUpdate(ADMIN, `/ban ${STRANGER}`));
  await webhook(env, msgUpdate(ADMIN, `/adduser ${STRANGER}`));
  assert.match(sentTexts().at(-1), /banned\. Use \/unban first/);
  // Even a stale picker tap cannot grant a banned user a plan.
  await webhook(env, cbUpdate(ADMIN, `adm:addplan:${STRANGER}:pro`));
  assert.match(sentTexts().at(-1), /banned/);
  assert.equal(db.subs.get(STRANGER).plan, "lifetime");
});

test("reminder date maths: 3d / 1d / today / yesterday only, monthly only", () => {
  const now = Date.parse("2026-12-29T03:30:00Z"); // cron time
  const sub = (plan, expires_at) => ({ telegram_id: 1, plan, expires_at });
  assert.equal(reminderDaysLeft(sub("starter", "2027-01-01 10:00:00"), now), 3);
  assert.equal(reminderDaysLeft(sub("pro", "2026-12-30 23:59:59"), now), 1);
  assert.equal(reminderDaysLeft(sub("pro", "2026-12-29 00:00:00"), now), 0);
  assert.equal(reminderDaysLeft(sub("starter", "2026-12-28 12:00:00"), now), -1);
  assert.equal(reminderDaysLeft(sub("pro", "2026-12-31 00:00:00"), now), null); // 2 days: no reminder
  assert.equal(reminderDaysLeft(sub("pro", "2026-12-27 00:00:00"), now), null); // expired 2d ago: done
  assert.equal(reminderDaysLeft(sub("lifetime", null), now), null);
  assert.equal(reminderDaysLeft(sub("pro", null), now), null);
  assert.equal(reminderDaysLeft(null, now), null);

  const due = selectReminders([
    sub("starter", "2027-01-01 00:00:00"),
    sub("pro", "2026-12-31 00:00:00"),
    sub("lifetime", null),
  ], now);
  assert.equal(due.length, 1);
  assert.equal(due[0].daysLeft, 3);

  assert.match(paymentReminderText(sub("starter", "2027-01-01 00:00:00"), 3), /expires in <b>3 days<\/b>/);
  assert.match(paymentReminderText(sub("pro", "2026-12-28 00:00:00"), -1), /expired yesterday/);
  assert.match(paymentReminderText(sub("pro", "2026-12-29 00:00:00"), 0), /\/plans/);
  assert.match(paymentReminderText(sub("pro", "2026-12-29 00:00:00"), 0), /eZ Cash/);
});

test("scheduled cron sends reminders only to due approved monthly subscribers", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);
  const now = Date.parse("2026-12-29T03:30:00Z");
  const seed = (id, plan, expires_at, status = "approved") => {
    db.users.set(id, { telegram_id: id, status, added_at: "2026-12-01 00:00:00", updated_at: "2026-12-01 00:00:00", added_by: ADMIN });
    db.seedSub(id, plan, expires_at);
  };
  seed(401, "starter", "2027-01-01 09:00:00"); // 3 days
  seed(402, "pro", "2026-12-30 09:00:00");     // tomorrow
  seed(403, "starter", "2026-12-29 09:00:00"); // today
  seed(404, "pro", "2026-12-28 09:00:00");     // expired yesterday
  seed(405, "pro", "2026-12-31 09:00:00");     // 2 days: skip
  seed(406, "lifetime", null);                 // lifetime: skip
  seed(407, "pro", "2026-12-20 09:00:00");     // long expired: skip
  seed(408, "pro", "2026-12-30 09:00:00", "banned"); // banned: skip

  tgCalls = [];
  const result = await handleScheduled(env, now);
  assert.equal(result.sent, 4);
  const reminded = tgCalls.filter((c) => c.method === "sendMessage").map((c) => c.body.chat_id).sort();
  assert.deepEqual(reminded, [401, 402, 403, 404]);
  const texts = Object.fromEntries(
    tgCalls.filter((c) => c.method === "sendMessage").map((c) => [c.body.chat_id, c.body.text]),
  );
  assert.match(texts[401], /Starter.*3 days/);
  assert.match(texts[402], /tomorrow/);
  assert.match(texts[403], /today/);
  assert.match(texts[404], /expired yesterday/);
  assert.match(texts[401], /Rs\. 490/);
  const kb = tgCalls.find((c) => c.body.chat_id === 401).body.reply_markup.inline_keyboard.flat()
    .map((b) => b.callback_data);
  assert.ok(kb.includes("plan:starter"));

  // Default export exposes scheduled() for Cloudflare cron.
  assert.equal(typeof worker.scheduled, "function");
  tgCalls = [];
  await worker.scheduled({ scheduledTime: now }, env, { waitUntil() {} });
  assert.equal(tgCalls.filter((c) => c.method === "sendMessage").length, 4);
});

test("analytics: gate visit + unlock counted, shown in Statistics", async () => {
  const db = new FakeD1();
  db.users.set(USER, { telegram_id: USER, status: "approved" });
  const id = db.seedLink(USER, "https://t.me/example", "https://example.com/file");
  const env = makeEnv(db, { GATE_TIMER_SECONDS: "0" });

  const cfg = await handleRequest(new Request(`https://link.kodez.dev/api/config/${id}`), env);
  assert.equal(cfg.status, 200);
  const { sessionToken } = await cfg.json();
  const un = await handleRequest(
    new Request(`https://link.kodez.dev/api/unlock/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken }),
    }),
    env,
  );
  assert.equal(un.status, 200);
  assert.deepEqual(db.events, [
    { link_id: id, kind: "click" },
    { link_id: id, kind: "unlock" },
  ]);

  await webhook(env, cbUpdate(USER, "my_stats"));
  const text = sentTexts().at(-1);
  assert.match(text, /Gate visits: <b>1<\/b>/);
  assert.match(text, /Unlocks: <b>1<\/b>/);
  assert.match(text, /Unlock rate: <b>100%<\/b>/);
  assert.match(text, new RegExp(`ID ${id}`));
});

test("customization: pro user sets theme/name/button/timer, gate applies them", async () => {
  const db = new FakeD1();
  db.users.set(USER, { telegram_id: USER, status: "approved" });
  const future = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 19).replace("T", " ");
  db.seedSub(USER, "pro", future);
  const id = db.seedLink(USER, "https://t.me/example", "https://example.com/file");
  const env = makeEnv(db);

  await webhook(env, cbUpdate(USER, "customize"));
  assert.match(sentTexts().at(-1), /Customize Your Gate Page/);
  await webhook(env, cbUpdate(USER, "cust:theme:ocean"));
  assert.equal(db.settings.get(USER).theme, "ocean");
  await webhook(env, cbUpdate(USER, "cust:channel"));
  await webhook(env, msgUpdate(USER, "@MyChannel <b>x</b>"));
  assert.equal(db.settings.get(USER).channel_name, "@MyChannel <b>x</b>");
  assert.match(sentTexts().at(-1), /@MyChannel &lt;b&gt;x&lt;\/b&gt;/);
  await webhook(env, cbUpdate(USER, "cust:button"));
  await webhook(env, msgUpdate(USER, "JOIN NOW"));
  await webhook(env, cbUpdate(USER, "cust:timer:5"));
  assert.equal(db.settings.get(USER).timer_seconds, 5);

  const cfg = await (await handleRequest(new Request(`https://link.kodez.dev/api/config/${id}`), env)).json();
  assert.equal(cfg.branding.theme, "ocean");
  assert.equal(cfg.branding.channelName, "@MyChannel <b>x</b>");
  assert.equal(cfg.steps.openButtonText, "JOIN NOW");
  assert.equal(cfg.timer.duration, 5);
  // Custom timer is enforced server-side via the signed token.
  const un = await handleRequest(
    new Request(`https://link.kodez.dev/api/unlock/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: cfg.sessionToken }),
    }),
    env,
  );
  assert.equal(un.status, 403);
  assert.equal((await un.json()).retryAfterSeconds, 5);

  await webhook(env, cbUpdate(USER, "cust:reset"));
  assert.equal(db.settings.has(USER), false);
  const cfg2 = await (await handleRequest(new Request(`https://link.kodez.dev/api/config/${id}`), env)).json();
  assert.equal(cfg2.branding.theme, "purple");
  assert.equal(cfg2.steps.openButtonText, "OPEN LINK");
  assert.equal(cfg2.timer.duration, 30);
});

test("customization: starter/no-plan denied, expired pro settings not applied", async () => {
  const db = new FakeD1();
  db.users.set(USER, { telegram_id: USER, status: "approved" });
  const future = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 19).replace("T", " ");
  db.seedSub(USER, "starter", future);
  const id = db.seedLink(USER, "https://t.me/example", "https://example.com/file");
  const env = makeEnv(db);

  await webhook(env, cbUpdate(USER, "customize"));
  assert.match(sentTexts().at(-1), /Pro feature/);
  await webhook(env, cbUpdate(USER, "cust:theme:gold"));
  assert.equal(db.settings.has(USER), false);

  // Settings saved while Pro stop applying once the plan lapses to Starter.
  db.settings.set(USER, {
    telegram_id: USER, theme: "gold", channel_name: "@X", button_text: "GO", timer_seconds: 5,
  });
  const cfg = await (await handleRequest(new Request(`https://link.kodez.dev/api/config/${id}`), env)).json();
  assert.equal(cfg.branding.theme, "purple");
  assert.equal(cfg.branding.channelName, null);
  assert.equal(cfg.timer.duration, 30);
});
