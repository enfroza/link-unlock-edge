import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  validateUrl,
  parseTelegramId,
  signGateToken,
  verifyGateToken,
  gateTimerState,
  timingSafeEqual,
} from "../src/lib.js";
import { handleRequest } from "../src/index.js";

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
    this.seq = 0;
  }
  prepare(sql) {
    return new FakeStatement(this, sql);
  }
  seedLink(telegram_id, open_url, unlock_url) {
    const id = ++this.seq;
    this.links.push({ id, telegram_id, open_url, unlock_url, created_at: "2026-12-28 00:00:00" });
    return id;
  }
  authorized(id) {
    return this.users.get(id)?.status === "approved";
  }
  query(sql, p) {
    if (sql.startsWith("SELECT status FROM approved_users")) {
      const u = this.users.get(p[0]);
      return u ? [{ status: u.status }] : [];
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
    if (sql.startsWith("SELECT id, open_url, unlock_url FROM links WHERE id")) {
      const l = this.links.find((x) => x.id === p[0]);
      return l ? [{ id: l.id, open_url: l.open_url, unlock_url: l.unlock_url }] : [];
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
    assert.ok(m[1].startsWith("https://media.giphy.com/"), `unexpected external URL: ${m[1]}`);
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
  assert.match(sentTexts().at(-1), /approved/);
  assert.equal(db.users.get(USER).status, "approved");

  // USER creates a link through the conversation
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
  await webhook(env, msgUpdate(ADMIN, `/adduser ${USER}`));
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
  await webhook(env, msgUpdate(ADMIN, `/adduser ${USER}`));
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
  await webhook(env, msgUpdate(ADMIN, `/adduser ${STRANGER}`));
  assert.match(sentTexts().at(-1), /re-approved|approved/);

  await webhook(env, msgUpdate(ADMIN, `/ban ${ADMIN}`));
  assert.match(sentTexts().at(-1), /owner account/);
  await webhook(env, msgUpdate(ADMIN, `/removeuser ${ADMIN}`));
  assert.match(sentTexts().at(-1), /owner account/);
});

test("edit/delete enforce ownership", async () => {
  const db = new FakeD1();
  const env = makeEnv(db);
  await webhook(env, msgUpdate(ADMIN, `/adduser ${USER}`));
  await webhook(env, msgUpdate(ADMIN, `/adduser ${STRANGER}`));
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
  await webhook(env, msgUpdate(ADMIN, `/adduser ${USER}`));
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
