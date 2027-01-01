// Link Unlock — Cloudflare Worker entrypoint.
//
// Routes:
//   GET  /                      gate page (/?id=N) or landing page
//   GET  /favicon.svg           inline SVG favicon / PWA icon
//   GET  /manifest.webmanifest  PWA-lite manifest
//   GET  /health                { status: "ok" }
//   GET  /api/config/{id}       start a gate session: openLinkUrl + signed
//                               sessionToken. NEVER contains unlockUrl.
//   POST /api/session/{id}      alias of the above
//   POST /api/unlock/{id}       { token } -> { unlockUrl } only after the
//                               server-enforced timer has elapsed
//   POST /telegram/webhook      Telegram updates (secret-token header)
//   scheduled()                 daily cron: subscription payment reminders
//
// Compatibility note: the old FastAPI /api/config/{id} returned unlockUrl in
// the same response (client-side timer only — trivially bypassable). The
// shape is otherwise the same (openLinkUrl, branding, steps, timer,
// messages) plus sessionToken; unlockUrl now comes from /api/unlock/{id}.

import { KEYBOARD_APK_B64 } from "./keyboard-apk.js";
import {
  gateTimerState,
  isSubscriptionActive,
  isValidTheme,
  parseTelegramId,
  validTimerSeconds,
  signGateToken,
  timingSafeEqual,
  verifyGateToken,
} from "./lib.js";
import { getLinkPublic, getSubscription, getUserSettings, recordLinkEvent } from "./db.js";
import { faviconSvg, gatePageHtml, landingPageHtml, legalPageHtml, manifestJson, pricingPageHtml } from "./gate.js";
import { handleTelegramUpdate, sendPaymentReminders } from "./telegram.js";

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

// Best-effort per-isolate rate limiting for the public endpoints. This is a
// speed bump against casual enumeration, not a hard guarantee: each Worker
// isolate keeps its own counters. For hard limits add a Cloudflare Rate
// Limiting rule on /api/* in the dashboard (see README).
const rateBuckets = new Map();
function rateLimited(key, limit, windowMs, nowMs) {
  const bucket = rateBuckets.get(key);
  if (!bucket || nowMs - bucket.start >= windowMs) {
    rateBuckets.set(key, { start: nowMs, count: 1 });
    if (rateBuckets.size > 10000) rateBuckets.clear();
    return false;
  }
  bucket.count += 1;
  return bucket.count > limit;
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

function htmlResponse(html) {
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data: 'self' https://media.giphy.com; manifest-src 'self'; base-uri 'none'; form-action 'none'",
      ...SECURITY_HEADERS,
    },
  });
}

function timerSeconds(env) {
  const n = Number(env.GATE_TIMER_SECONDS ?? 30);
  return Number.isFinite(n) && n >= 0 && n <= 3600 ? Math.floor(n) : 30;
}

/** Owner customization, applied only while owner is admin or on active Pro/Lifetime. */
async function ownerCustomization(env, ownerId) {
  if (!ownerId) return null;
  if (ownerId !== env.ADMIN_ID_NUM) {
    const sub = await getSubscription(env.DB, ownerId).catch(() => null);
    if (!isSubscriptionActive(sub, Date.now()) || sub.plan === "starter") return null;
  }
  return getUserSettings(env.DB, ownerId).catch(() => null);
}

async function startSession(env, linkId) {
  const row = await getLinkPublic(env.DB, linkId);
  if (!row) return jsonResponse({ detail: "Link configuration not found" }, 404);
  await recordLinkEvent(env.DB, linkId, "click");
  const custom = await ownerCustomization(env, row.telegram_id);
  const duration = validTimerSeconds(custom?.timer_seconds) ?? timerSeconds(env);
  const now = Math.floor(Date.now() / 1000);
  const sessionToken = await signGateToken(env.TOKEN_SECRET, linkId, now, 3600, duration);
  return jsonResponse({
    openLinkUrl: row.open_url,
    // unlockUrl is deliberately absent — see /api/unlock/{id}.
    sessionToken,
    unlockAvailableInSeconds: duration,
    branding: {
      pageTitle: "Link Unlock — Premium Content Gate",
      cardTitle: "UNLOCK <span>LINK</span>",
      cardSubtitle: "Complete the actions below to unlock the content",
      // Rendered via textContent on the gate page (never innerHTML).
      channelName: custom?.channel_name || null,
      theme: isValidTheme(custom?.theme) ? custom.theme : "purple",
    },
    steps: {
      step1Label: "Step 1 — Visit Link",
      step2Label: "Step 2 — Unlock Content",
      openButtonText: custom?.button_text || "OPEN LINK",
      unlockButtonText: "Complete Steps to Unlock",
    },
    timer: { duration },
    messages: {
      successTitle: "Link Unlocked!",
      successSub:
        "Your content has been unlocked successfully.<br/>The link has been opened in a new tab.",
    },
  });
}

async function unlock(env, request, linkId) {
  let token = null;
  try {
    const body = await request.json();
    token = body?.token ?? null;
  } catch {
    token = null;
  }
  const now = Math.floor(Date.now() / 1000);
  const verdict = await verifyGateToken(env.TOKEN_SECRET, token, linkId, now);
  if (!verdict.ok) {
    return jsonResponse({ detail: "Invalid or expired session", reason: verdict.reason }, 401);
  }
  const state = gateTimerState(verdict.payload, now, timerSeconds(env));
  if (!state.unlocked) {
    return jsonResponse(
      { detail: "Timer has not finished yet", retryAfterSeconds: state.retryAfterSeconds },
      403,
      { "Retry-After": String(state.retryAfterSeconds) },
    );
  }
  const row = await getLinkPublic(env.DB, linkId);
  if (!row) return jsonResponse({ detail: "Link configuration not found" }, 404);
  await recordLinkEvent(env.DB, linkId, "unlock");
  return jsonResponse({ unlockUrl: row.unlock_url });
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const nowMs = Date.now();

  // Normalize config once per request.
  const adminId = parseTelegramId(env.ADMIN_ID);
  const runtimeEnv = {
    ...env,
    ADMIN_ID_NUM: adminId ?? 0,
    FRONTEND_BASE_URL: (env.FRONTEND_BASE_URL ?? "https://link.kodez.dev").replace(/\/+$/, ""),
  };

  if (path === "/health" && request.method === "GET") {
    return jsonResponse({ status: "ok" });
  }

  if (path === "/" && request.method === "GET") {
    const opts = { baseUrl: runtimeEnv.FRONTEND_BASE_URL };
    return htmlResponse(url.searchParams.has("id") ? gatePageHtml(opts) : landingPageHtml(opts));
  }

  if (path === "/robots.txt" && request.method === "GET") {
    const base = runtimeEnv.FRONTEND_BASE_URL;
    return new Response(
      "User-agent: *\nAllow: /$\nAllow: /pricing\nAllow: /terms\nAllow: /privacy\nDisallow: /api/\nDisallow: /*?id=\n\nSitemap: " + base + "/sitemap.xml\n",
      { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400", ...SECURITY_HEADERS } }
    );
  }

  if (path === "/sitemap.xml" && request.method === "GET") {
    const base = runtimeEnv.FRONTEND_BASE_URL;
    const urls = ["/", "/pricing", "/terms", "/privacy"]
      .map((p) => `  <url><loc>${base}${p}</loc></url>`)
      .join("\n");
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
      { status: 200, headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=86400", ...SECURITY_HEADERS } }
    );
  }

  if (path === "/kodez-keyboard.apk" && request.method === "GET") {
    const bin = Uint8Array.from(atob(KEYBOARD_APK_B64), (ch) => ch.charCodeAt(0));
    return new Response(bin, {
      headers: {
        "Content-Type": "application/vnd.android.package-archive",
        "Content-Disposition": 'attachment; filename="KodezKeyboard.apk"',
        "Cache-Control": "no-store",
      },
    });
  }

  if (path === "/esana-news" && request.method === "GET") {
    try {
      const upstream = await fetch("https://esana-api.vercel.app/EsanaV4", {
        headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14) KodezKeyboard", "Accept": "application/json" },
      });
      const body = await upstream.text();
      return new Response(body, {
        status: upstream.status,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=120", ...SECURITY_HEADERS },
      });
    } catch {
      return jsonResponse({ detail: "upstream unavailable" }, 502);
    }
  }

  if (path === "/pricing" && request.method === "GET") {
    return htmlResponse(pricingPageHtml({ baseUrl: runtimeEnv.FRONTEND_BASE_URL }));
  }

  if ((path === "/terms" || path === "/privacy") && request.method === "GET") {
    return htmlResponse(legalPageHtml(path.slice(1), { baseUrl: runtimeEnv.FRONTEND_BASE_URL }));
  }

  if (path === "/favicon.svg" && request.method === "GET") {
    return new Response(faviconSvg(), {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        ...SECURITY_HEADERS,
      },
    });
  }

  if (path === "/manifest.webmanifest" && request.method === "GET") {
    return new Response(manifestJson(runtimeEnv.FRONTEND_BASE_URL), {
      status: 200,
      headers: {
        "Content-Type": "application/manifest+json; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
        ...SECURITY_HEADERS,
      },
    });
  }

  let m = path.match(/^\/api\/config\/([0-9]{1,19})$/);
  if (m && request.method === "GET") {
    if (rateLimited(`config:${ip}`, 60, 60_000, nowMs)) {
      return jsonResponse({ detail: "Too many requests" }, 429, { "Retry-After": "60" });
    }
    const linkId = parseTelegramId(m[1]);
    if (linkId === null) return jsonResponse({ detail: "Link configuration not found" }, 404);
    return startSession(runtimeEnv, linkId);
  }

  m = path.match(/^\/api\/session\/([0-9]{1,19})$/);
  if (m && request.method === "POST") {
    if (rateLimited(`config:${ip}`, 60, 60_000, nowMs)) {
      return jsonResponse({ detail: "Too many requests" }, 429, { "Retry-After": "60" });
    }
    const linkId = parseTelegramId(m[1]);
    if (linkId === null) return jsonResponse({ detail: "Link configuration not found" }, 404);
    return startSession(runtimeEnv, linkId);
  }

  m = path.match(/^\/api\/unlock\/([0-9]{1,19})$/);
  if (m && request.method === "POST") {
    if (rateLimited(`unlock:${ip}`, 30, 60_000, nowMs)) {
      return jsonResponse({ detail: "Too many requests" }, 429, { "Retry-After": "60" });
    }
    const linkId = parseTelegramId(m[1]);
    if (linkId === null) return jsonResponse({ detail: "Link configuration not found" }, 404);
    return unlock(runtimeEnv, request, linkId);
  }

  if (path === "/telegram/webhook" && request.method === "POST") {
    const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
    if (!env.WEBHOOK_SECRET || !timingSafeEqual(secret, env.WEBHOOK_SECRET)) {
      return jsonResponse({ detail: "Forbidden" }, 403);
    }
    let update;
    try {
      update = await request.json();
    } catch {
      return jsonResponse({ detail: "Bad request" }, 400);
    }
    try {
      await handleTelegramUpdate(runtimeEnv, update);
    } catch (err) {
      // Always 200 to Telegram so it does not retry-storm; log for debugging.
      console.error("webhook handler error:", err?.stack ?? err);
    }
    return jsonResponse({ ok: true });
  }

  if (request.method === "OPTIONS" && path.startsWith("/api/")) {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        ...SECURITY_HEADERS,
      },
    });
  }

  return jsonResponse({ detail: "Not found" }, 404);
}

/** Cron entrypoint (daily, see wrangler.toml [triggers]): payment reminders. */
export async function handleScheduled(env, nowMs = Date.now()) {
  const adminId = parseTelegramId(env.ADMIN_ID);
  const runtimeEnv = {
    ...env,
    ADMIN_ID_NUM: adminId ?? 0,
    FRONTEND_BASE_URL: (env.FRONTEND_BASE_URL ?? "https://link.kodez.dev").replace(/\/+$/, ""),
  };
  return sendPaymentReminders(runtimeEnv, nowMs);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
  scheduled(event, env, ctx) {
    const work = handleScheduled(env, event?.scheduledTime ?? Date.now()).catch((err) => {
      console.error("scheduled handler error:", err?.stack ?? err);
    });
    if (ctx?.waitUntil) ctx.waitUntil(work);
    return work;
  },
};
