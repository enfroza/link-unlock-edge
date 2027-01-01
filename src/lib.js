// Pure helpers shared by the Worker and the unit tests. No dependencies.

export const MAX_URL_LENGTH = 2048;
export const USERS_PER_PAGE = 10;
export const LINKS_PER_PAGE = 5;
export const STATUS_APPROVED = "approved";
export const STATUS_REMOVED = "removed";
export const STATUS_BANNED = "banned";

const URL_FORBIDDEN = /[\s\u0000-\u001f\u007f<>"`\\]/;

/**
 * Validate a user-supplied URL exactly like the original Python bot:
 * http/https only, host required, max 2048 chars, no whitespace/control/
 * angle-bracket/quote/backtick/backslash characters.
 * Returns { url } on success or { error } with a user-facing reason.
 */
export function validateUrl(text) {
  const value = String(text ?? "").trim();
  if (!value) return { error: "The URL is empty." };
  if (value.length > MAX_URL_LENGTH) {
    return { error: `The URL is too long (max ${MAX_URL_LENGTH} characters).` };
  }
  if (URL_FORBIDDEN.test(value)) {
    return { error: "The URL contains spaces or unsafe characters." };
  }
  let parts;
  try {
    parts = new URL(value);
  } catch {
    return { error: "The URL is malformed." };
  }
  if (parts.protocol !== "http:" && parts.protocol !== "https:") {
    return { error: "Only http:// and https:// URLs are allowed." };
  }
  if (!parts.hostname) return { error: "The URL has no host name." };
  return { url: value };
}

export function isValidUrl(text) {
  return validateUrl(text).error === undefined;
}

/** Parse a positive Telegram numeric ID (or link ID). Returns number or null. */
export function parseTelegramId(text) {
  const value = String(text ?? "").trim();
  if (!/^[0-9]{1,19}$/.test(value)) return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

export function esc(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function short(text, limit = 80) {
  const s = String(text);
  return s.length <= limit ? s : s.slice(0, limit - 1) + "…";
}

export function pageUrl(frontendBaseUrl, linkId) {
  return `${String(frontendBaseUrl).replace(/\/+$/, "")}/?id=${linkId}`;
}

/** Constant-time string comparison (lengths may leak, contents do not). */
export function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a ?? ""));
  const eb = new TextEncoder().encode(String(b ?? ""));
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ea[i % Math.max(ea.length, 1)] ?? 0) ^ (eb[i % Math.max(eb.length, 1)] ?? 0);
  }
  return diff === 0 && ea.length === eb.length;
}

// ---------------------------------------------------------------------------
// Gate session tokens: base64url(payloadJson) + "." + base64url(HMAC-SHA256)
// Payload: { id, iat, exp, n } — issued-at / expiry in epoch seconds.
// ---------------------------------------------------------------------------

function b64urlEncode(bytes) {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function b64urlDecode(text) {
  const b64 = text.replaceAll("-", "+").replaceAll("_", "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function signGateToken(secret, linkId, nowSeconds, ttlSeconds = 3600, durationSeconds = null) {
  const payload = {
    id: linkId,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
    ...(Number.isFinite(durationSeconds) ? { dur: Math.max(0, Math.floor(durationSeconds)) } : {}),
    n: b64urlEncode(crypto.getRandomValues(new Uint8Array(9))),
  };
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `${body}.${b64urlEncode(new Uint8Array(sig))}`;
}

/**
 * Verify a gate token for a link.
 * Returns { ok: true, payload } or { ok: false, reason } where reason is one of
 * "malformed" | "bad_signature" | "wrong_link" | "expired".
 */
export async function verifyGateToken(secret, token, linkId, nowSeconds) {
  if (typeof token !== "string") return { ok: false, reason: "malformed" };
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return { ok: false, reason: "malformed" };
  const body = token.slice(0, dot);
  const sigText = token.slice(dot + 1);
  let payload;
  let sig;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    sig = b64urlDecode(sigText);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const key = await hmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sig,
    new TextEncoder().encode(body),
  );
  if (!valid) return { ok: false, reason: "bad_signature" };
  if (payload.id !== linkId) return { ok: false, reason: "wrong_link" };
  if (typeof payload.iat !== "number" || typeof payload.exp !== "number") {
    return { ok: false, reason: "malformed" };
  }
  if (nowSeconds > payload.exp) return { ok: false, reason: "expired" };
  return { ok: true, payload };
}

/**
 * Decide whether the gate timer has elapsed for a verified token.
 * Returns { unlocked: true } or { unlocked: false, retryAfterSeconds }.
 */
export function gateTimerState(payload, nowSeconds, durationSeconds) {
  // Duration encoded in the signed token wins, so a custom timer set at
  // session start is enforced exactly even if settings change meanwhile.
  if (Number.isFinite(payload?.dur)) durationSeconds = payload.dur;
  const elapsed = nowSeconds - payload.iat;
  if (elapsed >= durationSeconds) return { unlocked: true, retryAfterSeconds: 0 };
  return { unlocked: false, retryAfterSeconds: durationSeconds - elapsed };
}

// ---------------------------------------------------------------------------
// Subscriptions (manual bank transfer / eZ Cash, admin-approved).
// Prices in LKR. No free trial. expires_at NULL means lifetime.
// ---------------------------------------------------------------------------

export const PLANS = {
  starter: { name: "Starter", price: 490, monthlyLimit: 200, days: 30 },
  pro: { name: "Pro", price: 990, monthlyLimit: null, days: 30 },
  lifetime: { name: "Lifetime", price: 9900, monthlyLimit: null, days: null },
};

export function isValidPlan(plan) {
  return Object.hasOwn(PLANS, plan);
}

/** Parse a D1 TIMESTAMP ("YYYY-MM-DD HH:MM:SS", UTC) or ISO string to ms. */
export function parseDbTime(value) {
  if (!value) return null;
  const ms = Date.parse(String(value).replace(" ", "T") + (String(value).endsWith("Z") ? "" : "Z"));
  return Number.isNaN(ms) ? null : ms;
}

export function formatDbTime(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Expiry for activating `plan` at `nowMs`. Monthly plans renew from the
 * current expiry when it is still in the future (no paid days lost);
 * lifetime never expires and is never downgraded by a monthly purchase.
 * Returns a D1 TIMESTAMP string, or null for lifetime.
 */
export function computeExpiry(plan, nowMs, current = null) {
  if (current && current.plan === "lifetime" && !current.expires_at) return null;
  const def = PLANS[plan];
  if (!def || def.days === null) return null;
  const currentMs = current ? parseDbTime(current.expires_at) : null;
  const base = currentMs && currentMs > nowMs ? currentMs : nowMs;
  return formatDbTime(base + def.days * 24 * 60 * 60 * 1000);
}

export function isSubscriptionActive(sub, nowMs) {
  if (!sub || !isValidPlan(sub.plan)) return false;
  if (!sub.expires_at) return sub.plan === "lifetime";
  const exp = parseDbTime(sub.expires_at);
  return exp !== null && exp > nowMs;
}

/**
 * May this user create a link now?
 * Returns { ok: true } or { ok: false, reason } where reason is one of
 * "no_subscription" | "expired" | "monthly_limit".
 */
export function canCreateLink({ isAdmin, sub, linksThisMonth, nowMs }) {
  if (isAdmin) return { ok: true };
  if (!sub) return { ok: false, reason: "no_subscription" };
  if (!isSubscriptionActive(sub, nowMs)) return { ok: false, reason: "expired" };
  const limit = PLANS[sub.plan].monthlyLimit;
  if (limit !== null && linksThisMonth >= limit) {
    return { ok: false, reason: "monthly_limit", limit };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Payment reminders (daily cron). Date-exact matching on UTC calendar dates
// makes each reminder fire once: 3 days before, 1 day before, on the expiry
// day, and 1 day after expiry. Monthly plans only; lifetime never reminds.
// ---------------------------------------------------------------------------

export const REMINDER_DAYS_LEFT = [3, 1, 0, -1];

function utcMidnightMs(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Whole UTC calendar days from `nowMs`'s date to the subscription expiry
 * date (negative once expired), or null when no reminder is due
 * (lifetime / no expiry / not a reminder day).
 */
export function reminderDaysLeft(sub, nowMs) {
  if (!sub || !isValidPlan(sub.plan) || PLANS[sub.plan].days === null) return null;
  const expMs = parseDbTime(sub.expires_at);
  if (expMs === null) return null;
  const diff = Math.round((utcMidnightMs(expMs) - utcMidnightMs(nowMs)) / 86400000);
  return REMINDER_DAYS_LEFT.includes(diff) ? diff : null;
}

/** Pick the subscriptions due a reminder on `nowMs`'s UTC date. */
export function selectReminders(subs, nowMs) {
  const due = [];
  for (const sub of subs ?? []) {
    const daysLeft = reminderDaysLeft(sub, nowMs);
    if (daysLeft !== null) due.push({ ...sub, daysLeft });
  }
  return due;
}

export function paymentReminderText(sub, daysLeft) {
  const def = PLANS[sub.plan];
  const when =
    daysLeft === 3 ? "expires in <b>3 days</b>"
    : daysLeft === 1 ? "expires <b>tomorrow</b>"
    : daysLeft === 0 ? "expires <b>today</b>"
    : "<b>expired yesterday</b>";
  return (
    `⏰ <b>Payment reminder</b>\n\n` +
    `Your <b>${def.name}</b> plan ${when} (${esc(sub.expires_at)} UTC).\n\n` +
    `To renew (Rs. ${def.price.toLocaleString("en-US")}/month), send /plans, ` +
    "pay by bank transfer / eZ Cash, and send your payment slip photo. " +
    "Your plan continues from the current expiry date — no paid days are lost."
  );
}

// ---------------------------------------------------------------------------
// Gate customization (Pro/Lifetime): themes + per-user text/timer settings.
// ---------------------------------------------------------------------------

export const THEMES = {
  purple: { label: "🟣 Kodez Purple" },
  ocean: { label: "🔵 Ocean Blue" },
  emerald: { label: "🟢 Emerald Green" },
  crimson: { label: "🔴 Crimson Red" },
  sunset: { label: "🟠 Sunset Orange" },
  black: { label: "⚫ Pure Black" },
  pink: { label: "🌸 Pink" },
  gold: { label: "🟡 Gold" },
};

export function isValidTheme(theme) {
  return Object.hasOwn(THEMES, theme);
}

export const TIMER_PRESETS = [5, 10, 15, 30, 45, 60];
export const CHANNEL_NAME_MAX = 40;
export const BUTTON_TEXT_MAX = 24;

/** Clean a customization text input. Returns { value } or { error }. */
export function sanitizeCustomText(text, maxLength) {
  const value = String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!value) return { error: "That text is empty. Please send some text." };
  if (value.length > maxLength) {
    return { error: `Too long — max ${maxLength} characters (yours is ${value.length}).` };
  }
  return { value };
}

/** Clamp a stored timer to the allowed 5-120s range, or null if unset/invalid. */
export function validTimerSeconds(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 5 && n <= 120 ? Math.floor(n) : null;
}
