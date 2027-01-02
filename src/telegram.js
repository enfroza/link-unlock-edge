// Telegram webhook handling: commands, inline buttons, multi-step
// conversations (state persisted in D1). Behaviour parity with main.py:
// invitation-only, private chats only, authorization re-checked on every
// update and every conversation step, owner-only admin tools.

import {
  LINKS_PER_PAGE,
  PLANS,
  THEMES,
  TIMER_PRESETS,
  CHANNEL_NAME_MAX,
  BUTTON_TEXT_MAX,
  canCreateLink,
  isValidTheme,
  sanitizeCustomText,
  validTimerSeconds,
  computeExpiry,
  isSubscriptionActive,
  isValidPlan,
  parseDbTime,
  paymentReminderText,
  selectReminders,
  USERS_PER_PAGE,
  esc,
  pageUrl,
  parseTelegramId,
  short,
  validateUrl,
} from "./lib.js";
import * as store from "./db.js";

const RESTRICTED_TEXT =
  "🔒 <b>Access Restricted</b>\n\n" +
  "This is a private Link Unlock Bot.\n\n" +
  "You are not authorized to create or manage links.\n\n" +
  "Please contact the administrator to request access.\n\n" +
  "<i>Use /help for more information.</i>";

const WELCOME_TEXT = "👋 <b>Welcome to Link Unlock</b>\n\nChoose an option below:";

const STATUS_LABEL = {
  approved: "✅ approved",
  removed: "⛔ removed",
  banned: "🚫 banned",
};
const INVALID_ID_TEXT =
  "⚠️ Invalid Telegram ID. Send the numeric user ID, e.g. <code>123456789</code>.";
const OWNER_TEXT =
  "ℹ️ That is the owner account. It always has full access and cannot be removed or banned.";

// Conversation states (stored in D1 conversation_state.state)
const S = {
  CREATE_OPEN: "create_open",
  CREATE_UNLOCK: "create_unlock",
  SET_OPEN: "set_open",
  EDIT_CHOOSE: "edit_choose",
  EDIT_FIELD: "edit_field",
  EDIT_VALUE: "edit_value",
  DELETE_CHOOSE: "delete_choose",
  DELETE_CONFIRM: "delete_confirm",
  ADMIN_ASK: "admin_ask",
  PAYMENT_SLIP: "payment_slip",
  CUSTOM_CHANNEL: "custom_channel",
  CUSTOM_BUTTON: "custom_button",
  CHANGE_ALL_OPEN: "change_all_open",
};

function audit(action, actor, target = "-", result = "ok") {
  console.log(`audit | action=${action} actor=${actor} target=${target} result=${result}`);
}

// ---- Telegram Bot API ------------------------------------------------------

export async function tgApi(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || (body && body.ok === false)) {
    console.error(`telegram api ${method} failed: ${res.status} ${JSON.stringify(body)}`);
  }
  return body;
}

function btn(text, callback_data) {
  return { text, callback_data };
}
function keyboard(rows) {
  return { inline_keyboard: rows };
}

function mainMenuKeyboard(userId, adminId) {
  const rows = [
    [btn("🆕 Create Link", "create_new")],
    [btn("📋 My Links", "my_links"), btn("🔗 Set Open URL", "set_open_url")],
    [btn("🔁 Change All Open Links", "change_all_open")],
    [btn("📊 Statistics", "my_stats"), btn("🎨 Customize", "customize")],
    [btn("❓ Help", "help")],
    [btn("💎 Plans", "plans"), btn("🧾 My Plan", "my_plan")],
  ];
  if (userId === adminId) {
    rows.push(
      [btn("👥 Manage Users", "adm:menu")],
      [btn("➕ Add User", "adm:ask:add"), btn("➖ Remove User", "adm:ask:remove")],
      [btn("📃 View All Users", "adm:users:all:0"), btn("📈 System Statistics", "adm:stats")],
    );
  }
  return keyboard(rows);
}

function cancelKeyboard() {
  return keyboard([[btn("❌ Cancel", "cancel")]]);
}
function homeKeyboard() {
  return keyboard([[btn("🏠 Main Menu", "main_menu")]]);
}
function afterCreateKeyboard() {
  return keyboard([
    [btn("➕ Create Another", "create_new")],
    [btn("🏠 Main Menu", "main_menu")],
  ]);
}
function navRow(prefix, page, pages) {
  const row = [];
  if (page > 0) row.push(btn("◀ Prev", `${prefix}${page - 1}`));
  row.push(btn(`${page + 1}/${pages}`, "noop"));
  if (page < pages - 1) row.push(btn("Next ▶", `${prefix}${page + 1}`));
  return row;
}

async function sendMessage(env, chatId, text, replyMarkup) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgApi(env, "sendMessage", payload);
}

/** Edit the callback message when possible, else send a new one. */
async function sendOrEdit(env, ctx, text, replyMarkup) {
  if (ctx.callbackId) {
    await tgApi(env, "answerCallbackQuery", { callback_query_id: ctx.callbackId });
    if (ctx.messageId) {
      const payload = {
        chat_id: ctx.chatId,
        message_id: ctx.messageId,
        text,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      };
      if (replyMarkup) payload.reply_markup = replyMarkup;
      const res = await tgApi(env, "editMessageText", payload);
      if (res && res.ok) return;
    }
  }
  await sendMessage(env, ctx.chatId, text, replyMarkup);
}

function plansKeyboard() {
  return keyboard([
    [btn("⭐ Starter — Rs. 490/month", "plan:starter")],
    [btn("🚀 Pro — Rs. 990/month", "plan:pro")],
    [btn("♾️ Lifetime — Rs. 5,900", "plan:lifetime")],
    [btn("🏠 Main Menu", "main_menu")],
  ]);
}

function plansText() {
  return (
    "💎 <b>Link Unlock Plans</b>\n\n" +
    "⭐ <b>Starter — Rs. 490/month</b>\n200 links/month, custom timer\n\n" +
    "🚀 <b>Pro — Rs. 990/month</b>\nUnlimited links, gate customization (themes, channel name, button text, timer), all features\n\n" +
    "♾️ <b>Lifetime — Rs. 5,900</b>\nPro features forever, pay once\n\n" +
    "Payment: bank transfer / eZ Cash. Choose a plan below:"
  );
}

async function denyAccess(env, ctx) {
  if (ctx.callbackId) {
    await tgApi(env, "answerCallbackQuery", {
      callback_query_id: ctx.callbackId,
      text: "🔒 Access restricted.",
      show_alert: true,
    });
    if (ctx.messageId) {
      await tgApi(env, "editMessageText", {
        chat_id: ctx.chatId,
        message_id: ctx.messageId,
        text: RESTRICTED_TEXT,
        parse_mode: "HTML",
        reply_markup: plansKeyboard(),
      });
    }
    return;
  }
  await sendMessage(env, ctx.chatId, RESTRICTED_TEXT, plansKeyboard());
}

async function denyAdmin(env, ctx) {
  if (ctx.callbackId) {
    await tgApi(env, "answerCallbackQuery", {
      callback_query_id: ctx.callbackId,
      text: "⛔ Administrator only.",
      show_alert: true,
    });
    return;
  }
  await sendMessage(env, ctx.chatId, "⛔ This command is restricted to the administrator.");
}

// ---- admin actions ----------------------------------------------------------

async function actionAdd(env, raw, admin) {
  const target = parseTelegramId(raw);
  if (target === null) return INVALID_ID_TEXT;
  const { result, links } = await store.approveUser(env.DB, target, admin, env.ADMIN_ID_NUM);
  audit("adduser", admin, target, result);
  const ident = `<code>${target}</code>`;
  if (result === "owner") return OWNER_TEXT;
  if (result === "already") return `ℹ️ User ${ident} is already approved.`;
  if (result === "banned") return `🚫 User ${ident} is banned. Use /unban first, then /adduser.`;
  // Notify the user (best effort — they may never have started the bot).
  await tgApi(env, "sendMessage", {
    chat_id: target,
    text: "✅ <b>You have been approved.</b>\n\nSend /start to open your dashboard.",
    parse_mode: "HTML",
  }).catch(() => {});
  if (result === "readded") {
    return `✅ User ${ident} re-approved.\nAccess restored to their ${links} existing link(s) and saved settings.`;
  }
  return `✅ User ${ident} approved.`;
}

// ---- add user with plan selection ------------------------------------------
// After the admin sends an ID, they pick a plan (or approve-only) before
// anything is granted. Callback: adm:addplan:<telegram_id>:<plan|none>

function addPlanKeyboard(target) {
  return keyboard([
    [btn("⭐ Starter — Rs. 490/month", `adm:addplan:${target}:starter`)],
    [btn("🚀 Pro — Rs. 990/month", `adm:addplan:${target}:pro`)],
    [btn("♾️ Lifetime — Rs. 5,900", `adm:addplan:${target}:lifetime`)],
    [btn("✅ No plan — approve only", `adm:addplan:${target}:none`)],
    [btn("🏠 Main Menu", "main_menu")],
  ]);
}

/**
 * Validate an add-user target and render the plan picker.
 * Returns { text, markup } — markup is null for owner/banned/invalid.
 */
async function renderAddPlanPrompt(env, raw) {
  const target = parseTelegramId(raw);
  if (target === null) return { text: INVALID_ID_TEXT, markup: null };
  if (target === env.ADMIN_ID_NUM) return { text: OWNER_TEXT, markup: null };
  const status = await store.getUserStatus(env.DB, target);
  if (status === "banned") {
    return {
      text: `🚫 User <code>${target}</code> is banned. Use /unban first, then add them again.`,
      markup: null,
    };
  }
  const sub = await store.getSubscription(env.DB, target);
  const lines = [`➕ <b>Add User</b> <code>${target}</code>\n`];
  if (status === "approved") lines.push("Already approved — picking a plan assigns/extends their subscription.");
  else if (status === "removed") lines.push("Previously removed — access will be restored.");
  if (sub) {
    lines.push(
      `Current plan: <b>${planLabel(sub.plan)}</b>` +
        (sub.expires_at ? ` until ${esc(sub.expires_at)} UTC` : " (lifetime)"),
    );
  }
  lines.push("\nChoose a plan to activate, or approve without a plan:");
  return { text: lines.join("\n"), markup: addPlanKeyboard(target) };
}

/** Apply the admin's plan choice from the add-user picker. Returns admin text. */
async function applyAddPlan(env, target, choice, admin) {
  if (target === env.ADMIN_ID_NUM) return OWNER_TEXT;
  const status = await store.getUserStatus(env.DB, target);
  if (status === "banned") {
    return `🚫 User <code>${target}</code> is banned. Use /unban first, then add them again.`;
  }
  if (choice === "none") return actionAdd(env, String(target), admin);
  // Guard against double-taps extending the plan twice.
  const current = await store.getSubscription(env.DB, target);
  const updatedMs = current ? parseDbTime(current.updated_at) : null;
  if (current && current.plan === choice && updatedMs && Date.now() - updatedMs < 120_000
      && isSubscriptionActive(current, Date.now())) {
    return `ℹ️ Already processed: <code>${target}</code> — ${planLabel(choice)} is active` +
      (current.expires_at ? ` until ${esc(current.expires_at)} UTC.` : " (lifetime).");
  }
  const { plan: effective, expiresAt } = await activateSubscription(env, target, choice, admin);
  await tgApi(env, "sendMessage", {
    chat_id: target,
    text: "✅ <b>You have been approved.</b>\n\n" + activationText(effective, expiresAt),
    parse_mode: "HTML",
  }).catch(() => {});
  const verb = status === "approved" ? "plan updated" : status === "removed" ? "re-approved" : "approved";
  return (
    `✅ User <code>${target}</code> ${verb} with <b>${planLabel(effective)}</b>` +
    (expiresAt ? ` until <b>${esc(expiresAt)} UTC</b>.` : " (lifetime).")
  );
}

async function actionRemove(env, raw, admin) {
  const target = parseTelegramId(raw);
  if (target === null) return INVALID_ID_TEXT;
  const { result, links } = await store.removeUser(env.DB, target, env.ADMIN_ID_NUM);
  audit("removeuser", admin, target, result);
  const ident = `<code>${target}</code>`;
  if (result === "owner") return OWNER_TEXT;
  if (result === "unknown") return `❓ Unknown user ${ident}: no access record.`;
  if (result === "banned") return `🚫 User ${ident} is banned (no access). Use /unban to lift the ban.`;
  if (result === "already_removed") return `ℹ️ User ${ident} is already removed.`;
  return (
    `⛔ Access revoked for ${ident}.\n` +
    `Their ${links} link(s) and saved settings are preserved and existing public links keep working. ` +
    `Use /adduser to restore access.`
  );
}

async function actionBan(env, raw, admin) {
  const target = parseTelegramId(raw);
  if (target === null) return INVALID_ID_TEXT;
  const { result, links } = await store.banUser(env.DB, target, admin, env.ADMIN_ID_NUM);
  audit("ban", admin, target, result);
  const ident = `<code>${target}</code>`;
  if (result === "owner") return OWNER_TEXT;
  if (result === "already_banned") return `ℹ️ User ${ident} is already banned.`;
  const note = result === "banned_new" ? " (no previous record — pre-emptive ban)" : "";
  return `🚫 User ${ident} banned${note}.\nTheir ${links} link(s) and settings are preserved; public links keep working.`;
}

async function actionUnban(env, raw, admin) {
  const target = parseTelegramId(raw);
  if (target === null) return INVALID_ID_TEXT;
  const { result } = await store.unbanUser(env.DB, target, env.ADMIN_ID_NUM);
  audit("unban", admin, target, result);
  const ident = `<code>${target}</code>`;
  if (result === "owner") return OWNER_TEXT;
  if (result === "unknown") return `❓ Unknown user ${ident}: no access record.`;
  if (result === "not_banned") return `ℹ️ User ${ident} is not banned.`;
  return `✅ Ban lifted for ${ident}. Status is now 'removed' — use /adduser to restore access.`;
}

const ADMIN_ACTIONS = {
  add: actionAdd,
  remove: actionRemove,
  ban: actionBan,
  unban: actionUnban,
};
const ACTION_PROMPT = {
  add: "➕ <b>Add User</b>",
  remove: "➖ <b>Remove User</b>",
  ban: "🚫 <b>Ban User</b>",
  unban: "✅ <b>Unban User</b>",
};


// ---- subscriptions ----------------------------------------------------------

function planLabel(plan) {
  return PLANS[plan] ? PLANS[plan].name : plan;
}

async function renderMyPlan(env, userId, adminId) {
  if (userId === adminId) return "🧾 <b>My Plan</b>\n\n👑 Owner account — unlimited, no subscription needed.";
  const sub = await store.getSubscription(env.DB, userId);
  const used = await store.countLinksThisMonth(env.DB, userId);
  if (!sub) {
    return `🧾 <b>My Plan</b>\n\nNo active subscription.\nLinks created this month: <b>${used}</b>\n\nTap 💎 Plans to subscribe.`;
  }
  const active = isSubscriptionActive(sub, Date.now());
  const limit = PLANS[sub.plan].monthlyLimit;
  const lines = [
    "🧾 <b>My Plan</b>\n",
    `Plan: <b>${planLabel(sub.plan)}</b> ${active ? "✅ active" : "⛔ expired"}`,
    sub.expires_at ? `Expires: <b>${esc(sub.expires_at)} UTC</b>` : "Expires: <b>never (lifetime)</b>",
    `Links this month: <b>${used}${limit === null ? " (unlimited)" : ` / ${limit}`}</b>`,
  ];
  if (!active) lines.push("\nRenew via 💎 Plans to create links again.");
  return lines.join("\n");
}

/** Activate/renew a subscription and ensure bot access. Returns the row. */
async function activateSubscription(env, target, plan, admin) {
  const current = await store.getSubscription(env.DB, target);
  // A lifetime plan is never downgraded by a monthly purchase.
  const effectivePlan = current && current.plan === "lifetime" && !current.expires_at ? "lifetime" : plan;
  const expiresAt = computeExpiry(plan, Date.now(), current);
  await store.upsertSubscription(env.DB, target, effectivePlan, expiresAt);
  await store.ensureApprovedUser(env.DB, target, admin);
  audit("activate_subscription", admin, target, effectivePlan);
  return { plan: effectivePlan, expiresAt };
}

function activationText(plan, expiresAt) {
  return (
    `✅ <b>${planLabel(plan)} plan activated!</b>\n\n` +
    (expiresAt ? `Valid until: <b>${esc(expiresAt)} UTC</b>\n\n` : "Valid forever. ♾️\n\n") +
    "Send /start to open your dashboard and create links."
  );
}

/** Gate link creation on an active subscription (admin exempt). */
async function requireSubscription(env, ctx, adminId) {
  if (ctx.userId === adminId) return true;
  const sub = await store.getSubscription(env.DB, ctx.userId);
  const used = sub && PLANS[sub.plan]?.monthlyLimit !== null
    ? await store.countLinksThisMonth(env.DB, ctx.userId)
    : 0;
  const verdict = canCreateLink({ isAdmin: false, sub, linksThisMonth: used, nowMs: Date.now() });
  if (verdict.ok) return true;
  await store.clearConversation(env.DB, ctx.userId);
  const text =
    verdict.reason === "monthly_limit"
      ? `⚠️ <b>Monthly limit reached</b>\n\nYour Starter plan allows ${verdict.limit} links/month and you have used them all.\n\nUpgrade to Pro for unlimited links:`
      : verdict.reason === "expired"
        ? "⛔ <b>Subscription expired</b>\n\nRenew your plan to create links again:"
        : "💎 <b>Subscription required</b>\n\nYou need an active plan to create links. Choose one:";
  audit("create_link", ctx.userId, "-", verdict.reason);
  if (ctx.callbackId) {
    await sendOrEdit(env, ctx, text, plansKeyboard());
  } else {
    await sendMessage(env, ctx.chatId, text, plansKeyboard());
  }
  return false;
}


// ---- gate customization (Pro/Lifetime) --------------------------------------

async function canCustomize(env, userId, adminId) {
  if (userId === adminId) return true;
  const sub = await store.getSubscription(env.DB, userId);
  return isSubscriptionActive(sub, Date.now()) && sub.plan !== "starter";
}

async function renderCustomize(env, userId) {
  const st = (await store.getUserSettings(env.DB, userId)) ?? {};
  const theme = isValidTheme(st.theme) ? st.theme : "purple";
  const timer = validTimerSeconds(st.timer_seconds);
  const text =
    "🎨 <b>Customize Your Gate Page</b>\n\n" +
    `🎨 Theme: <b>${THEMES[theme].label}</b>\n` +
    `📢 Channel name: <b>${st.channel_name ? esc(st.channel_name) : "not set"}</b>\n` +
    `🔘 Button text: <b>${esc(st.button_text || "OPEN LINK")}</b>\n` +
    `⏱ Timer: <b>${timer ? `${timer} seconds` : "default (30 seconds)"}</b>\n\n` +
    "Changes apply to all your links. The Kodez logo stays as it is.";
  const markup = keyboard([
    [btn("🎨 Theme", "cust:theme"), btn("📢 Channel Name", "cust:channel")],
    [btn("🔘 Button Text", "cust:button"), btn("⏱ Timer", "cust:timer")],
    [btn("♻️ Reset to Default", "cust:reset")],
    [btn("🏠 Main Menu", "main_menu")],
  ]);
  return { text, markup };
}

async function showCustomize(env, ctx) {
  const { text, markup } = await renderCustomize(env, ctx.userId);
  await sendOrEdit(env, ctx, text, markup);
}

async function denyCustomize(env, ctx) {
  const text =
    "🎨 <b>Customization is a Pro feature</b>\n\n" +
    "Themes, channel name, button text and custom timer are available on " +
    "<b>Pro</b> and <b>Lifetime</b> plans. Upgrade to customize your gate page:";
  if (ctx.callbackId) await sendOrEdit(env, ctx, text, plansKeyboard());
  else await sendMessage(env, ctx.chatId, text, plansKeyboard());
}

// ---- list renderers ---------------------------------------------------------

async function renderUserList(env, statusFilter, page) {
  if (!["approved", "removed", "banned", "all"].includes(statusFilter)) {
    statusFilter = "approved";
  }
  const { total } = await store.listUsers(env.DB, statusFilter, 1, 0);
  const pages = Math.max(1, Math.ceil(total / USERS_PER_PAGE));
  page = Math.min(Math.max(page, 0), pages - 1);
  const { rows } = await store.listUsers(env.DB, statusFilter, USERS_PER_PAGE, page * USERS_PER_PAGE);
  const title = {
    approved: "Approved users",
    removed: "Removed users",
    banned: "Banned users",
    all: "All users",
  }[statusFilter];
  const lines = [`👥 <b>${title}</b> (${total})\n`];
  if (rows.length === 0) lines.push("<i>No users.</i>");
  for (const row of rows) {
    lines.push(
      `• <code>${row.telegram_id}</code> — ${STATUS_LABEL[row.status]} · ${row.link_count} link(s)`,
    );
  }
  const kb = keyboard([
    navRow(`adm:users:${statusFilter}:`, page, pages),
    [
      btn("✅", "adm:users:approved:0"),
      btn("⛔", "adm:users:removed:0"),
      btn("🚫", "adm:users:banned:0"),
      btn("All", "adm:users:all:0"),
    ],
    [btn("🏠 Main Menu", "main_menu")],
  ]);
  return { text: lines.join("\n"), markup: kb };
}

function renderSystemStats(stats) {
  return (
    "📈 <b>System Statistics</b>\n\n" +
    `✅ Approved users: <b>${stats.approved}</b>\n` +
    `⛔ Removed users: <b>${stats.removed}</b>\n` +
    `🚫 Banned users: <b>${stats.banned}</b>\n\n` +
    `🔗 Total links: <b>${stats.total_links}</b> (by ${stats.creators} creator(s))\n` +
    `🆕 Created in last 24h: <b>${stats.links_last_24h}</b>\n` +
    `🔢 Highest link ID: <b>${stats.last_id}</b>\n` +
    `📦 Links whose creator has no access: <b>${stats.links_without_access}</b>`
  );
}

async function renderAllLinks(env, page) {
  const { total } = await store.listAllLinks(env.DB, 1, 0);
  const pages = Math.max(1, Math.ceil(total / LINKS_PER_PAGE));
  page = Math.min(Math.max(page, 0), pages - 1);
  const { rows } = await store.listAllLinks(env.DB, LINKS_PER_PAGE, page * LINKS_PER_PAGE);
  const lines = [`🗂 <b>All links</b> (${total})\n`];
  if (rows.length === 0) lines.push("<i>No links.</i>");
  for (const row of rows) {
    lines.push(
      `<b>ID ${row.id}</b> · owner <code>${row.telegram_id}</code> · ${esc(row.created_at)}\n` +
        `🔗 <code>${esc(short(row.open_url, 60))}</code>\n` +
        `🔓 <code>${esc(short(row.unlock_url, 60))}</code>\n`,
    );
  }
  const kb = keyboard([navRow("adm:links:", page, pages), [btn("🏠 Main Menu", "main_menu")]]);
  return { text: lines.join("\n"), markup: kb };
}

// ---- main update handler ----------------------------------------------------

/**
 * Handle one Telegram update. env must contain DB, BOT_TOKEN,
 * FRONTEND_BASE_URL and ADMIN_ID_NUM (parsed number).
 */
export async function handleTelegramUpdate(env, update) {
  const adminId = env.ADMIN_ID_NUM;
  const message = update.message ?? null;
  const callback = update.callback_query ?? null;
  const from = callback?.from ?? message?.from ?? null;
  const chat = callback?.message?.chat ?? message?.chat ?? null;
  if (!from || !chat || chat.type !== "private") return; // private chats only

  const ctx = {
    userId: from.id,
    chatId: chat.id,
    messageId: callback?.message?.message_id ?? null,
    callbackId: callback?.id ?? null,
    username: from.username ?? null,
  };
  const db = env.DB;

  const requireApproved = async () => {
    if (await store.isAuthorized(db, ctx.userId, adminId)) return true;
    await store.clearConversation(db, ctx.userId);
    console.log(`auth | denied user=${ctx.userId}`);
    await denyAccess(env, ctx);
    return false;
  };
  const requireAdmin = async () => {
    if (ctx.userId === adminId) return true;
    console.log(`auth | admin-only denied user=${ctx.userId}`);
    await denyAdmin(env, ctx);
    return false;
  };
  const menu = () => mainMenuKeyboard(ctx.userId, adminId);

  // ---------- callback queries ----------
  if (callback) {
    const data = String(callback.data ?? "");

    if (data === "noop") {
      await tgApi(env, "answerCallbackQuery", { callback_query_id: ctx.callbackId });
      return;
    }
    if (data === "help") return helpHandler(env, ctx, true);

    // Subscription purchase — available before approval (buying grants it).
    if (data === "plans") {
      await sendOrEdit(env, ctx, plansText(), plansKeyboard());
      return;
    }
    if (data === "my_plan") {
      await sendOrEdit(env, ctx, await renderMyPlan(env, ctx.userId, adminId), plansKeyboard());
      return;
    }
    let pm = data.match(/^plan:(starter|pro|lifetime)$/);
    if (pm) {
      const plan = pm[1];
      if ((await store.getUserStatus(db, ctx.userId)) === "banned") {
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: ctx.callbackId,
          text: "🚫 This account is banned.",
          show_alert: true,
        });
        return;
      }
      await store.setConversation(db, ctx.userId, S.PAYMENT_SLIP, { plan });
      const details = (env.PAYMENT_DETAILS ?? "").trim();
      const payText = details
        ? `🏦 <b>Payment details</b>\n\n<code>${esc(details)}</code>`
        : "🏦 Payment details are not set up yet — please contact the administrator to pay.";
      await sendOrEdit(
        env, ctx,
        `💎 <b>${planLabel(plan)} — Rs. ${PLANS[plan].price.toLocaleString("en-US")}</b>\n\n` +
          `${payText}\n\n` +
          "After paying, <b>send your payment slip</b> here — a photo or the PDF receipt from your bank app. " +
          "Your plan is activated once the administrator approves it.",
        cancelKeyboard(),
      );
      return;
    }
    // Admin approves/rejects a payment slip.
    pm = data.match(/^pay:(approve|reject):(\d{1,19}):(starter|pro|lifetime)$/);
    if (pm) {
      if (!(await requireAdmin())) return;
      const [, decision, rawTarget, plan] = pm;
      const target = parseTelegramId(rawTarget);
      await tgApi(env, "answerCallbackQuery", { callback_query_id: ctx.callbackId });
      if (target === null) return;
      let caption;
      if (decision === "approve") {
        const current = await store.getSubscription(db, target);
        const updatedMs = current ? parseDbTime(current.updated_at) : null;
        if (current && current.plan === plan && updatedMs && Date.now() - updatedMs < 120_000
            && isSubscriptionActive(current, Date.now())) {
          caption = `ℹ️ Already processed: <code>${target}</code> — ${planLabel(plan)} is active.`;
        } else {
          const { plan: effective, expiresAt } = await activateSubscription(env, target, plan, ctx.userId);
          caption = `✅ Approved: <code>${target}</code> — ${planLabel(effective)}${expiresAt ? ` until ${esc(expiresAt)} UTC` : " (lifetime)"}`;
          await tgApi(env, "sendMessage", {
            chat_id: target,
            text: activationText(effective, expiresAt),
            parse_mode: "HTML",
          }).catch(() => {});
        }
      } else {
        audit("reject_payment", ctx.userId, target, plan);
        caption = `❌ Rejected: <code>${target}</code> — ${planLabel(plan)} payment not approved.`;
        await tgApi(env, "sendMessage", {
          chat_id: target,
          text: "❌ <b>Payment not approved</b>\n\nYour payment slip could not be verified. Please contact the administrator, or send a clear slip photo via /plans.",
          parse_mode: "HTML",
        }).catch(() => {});
      }
      if (ctx.messageId) {
        await tgApi(env, "editMessageCaption", {
          chat_id: ctx.chatId,
          message_id: ctx.messageId,
          caption,
          parse_mode: "HTML",
        }).catch(() => {});
      }
      await sendMessage(env, ctx.chatId, caption);
      return;
    }

    if (data === "cancel") {
      const conv = await store.getConversation(db, ctx.userId);
      if (conv && conv.state === S.PAYMENT_SLIP) {
        await store.clearConversation(db, ctx.userId);
        await sendOrEdit(env, ctx, plansText(), plansKeyboard());
        return;
      }
    }

    // Admin callbacks
    if (data.startsWith("adm:")) {
      if (!(await requireAdmin())) return;
      if (data === "adm:menu") {
        const kb = keyboard([
          [btn("➕ Add User", "adm:ask:add"), btn("➖ Remove User", "adm:ask:remove")],
          [btn("🚫 Ban User", "adm:ask:ban"), btn("✅ Unban User", "adm:ask:unban")],
          [btn("📃 All Users", "adm:users:all:0")],
          [btn("🗂 All Links", "adm:links:0")],
          [btn("📈 System Statistics", "adm:stats")],
          [btn("🏠 Main Menu", "main_menu")],
        ]);
        await sendOrEdit(env, ctx, "👥 <b>Manage Users</b>", kb);
        return;
      }
      if (data === "adm:stats") {
        await sendOrEdit(env, ctx, renderSystemStats(await store.getSystemStats(db, adminId)), homeKeyboard());
        return;
      }
      let m = data.match(/^adm:ask:(add|remove|ban|unban)$/);
      if (m) {
        await store.setConversation(db, ctx.userId, S.ADMIN_ASK, { action: m[1] });
        await sendOrEdit(
          env, ctx,
          `${ACTION_PROMPT[m[1]]}\n\nSend the user's numeric Telegram ID:`,
          cancelKeyboard(),
        );
        return;
      }
      m = data.match(/^adm:addplan:(\d{1,19}):(starter|pro|lifetime|none)$/);
      if (m) {
        const target = parseTelegramId(m[1]);
        if (target === null) {
          await sendOrEdit(env, ctx, INVALID_ID_TEXT, menu());
          return;
        }
        const resultText = await applyAddPlan(env, target, m[2], ctx.userId);
        await sendOrEdit(env, ctx, resultText, menu());
        return;
      }
      m = data.match(/^adm:users:(approved|removed|banned|all):(\d{1,6})$/);
      if (m) {
        const { text, markup } = await renderUserList(env, m[1], Number(m[2]));
        await sendOrEdit(env, ctx, text, markup);
        return;
      }
      m = data.match(/^adm:links:(\d{1,6})$/);
      if (m) {
        const { text, markup } = await renderAllLinks(env, Number(m[1]));
        await sendOrEdit(env, ctx, text, markup);
        return;
      }
      await sendOrEdit(env, ctx, WELCOME_TEXT, menu());
      return;
    }

    // Everything below needs an approved user (checked fresh).
    if (data === "main_menu") {
      await store.clearConversation(db, ctx.userId);
      if (await store.isAuthorized(db, ctx.userId, adminId)) {
        await sendOrEdit(env, ctx, WELCOME_TEXT, menu());
      } else {
        await sendOrEdit(env, ctx, RESTRICTED_TEXT, plansKeyboard());
      }
      return;
    }
    if (!(await requireApproved())) return;

    if (data === "cancel") {
      await store.clearConversation(db, ctx.userId);
      await sendOrEdit(env, ctx, "❌ <b>Cancelled.</b>\n\nChoose an option below:", menu());
      return;
    }
    if (data === "create_new") {
      if (!(await requireSubscription(env, ctx, adminId))) return;
      await store.clearConversation(db, ctx.userId);
      const saved = await store.getSavedOpenUrl(db, ctx.userId);
      await store.setConversation(db, ctx.userId, S.CREATE_OPEN, {});
      if (saved) {
        const kb = keyboard([
          [btn("✅ Use saved open URL", "use_saved_open")],
          [btn("❌ Cancel", "cancel")],
        ]);
        await sendOrEdit(
          env, ctx,
          "🔗 <b>Step 1/2 — Open Link URL</b>\n\n" +
            `You have a saved open URL:\n<code>${esc(short(saved, 200))}</code>\n\n` +
            "Tap the button to reuse it, or send a new URL.",
          kb,
        );
      } else {
        await sendOrEdit(
          env, ctx,
          "🔗 <b>Step 1/2 — Open Link URL</b>\n\n" +
            "Send me the URL you want as the <b>Open Link</b> (shown to visitors as Step 1).\n\n" +
            "<i>It will be saved for reuse next time.</i>",
          cancelKeyboard(),
        );
      }
      return;
    }
    if (data === "use_saved_open") {
      const conv = await store.getConversation(db, ctx.userId);
      if (!conv || conv.state !== S.CREATE_OPEN) {
        await sendOrEdit(env, ctx, WELCOME_TEXT, menu());
        return;
      }
      const saved = await store.getSavedOpenUrl(db, ctx.userId);
      if (!saved) {
        await tgApi(env, "answerCallbackQuery", {
          callback_query_id: ctx.callbackId,
          text: "No saved open URL found.",
          show_alert: true,
        });
        await sendOrEdit(
          env, ctx,
          "🔗 <b>Step 1/2 — Open Link URL</b>\n\nNo saved open URL. Please send one now.",
          cancelKeyboard(),
        );
        return;
      }
      await store.setConversation(db, ctx.userId, S.CREATE_UNLOCK, { open_url: saved });
      await sendOrEdit(
        env, ctx,
        "🔓 <b>Step 2/2 — Unlock Link URL</b>\n\n" +
          `Open URL (saved): <code>${esc(short(saved, 200))}</code>\n\n` +
          "Now send me the <b>Unlock Link</b> URL (revealed after visitors complete the steps).",
        cancelKeyboard(),
      );
      return;
    }
    if (data === "change_all_open") {
      await store.clearConversation(db, ctx.userId);
      const total = await store.countLinksForUser(db, ctx.userId);
      await store.setConversation(db, ctx.userId, S.CHANGE_ALL_OPEN, {});
      await sendOrEdit(
        env, ctx,
        "🔁 <b>Change All Open Links</b>\n\n" +
          `This updates the <b>Open URL</b> on all <b>${total}</b> of your existing links, ` +
          "and saves it as your default for new links.\n\nSend the new Open URL:",
        cancelKeyboard(),
      );
      return;
    }
    if (data === "set_open_url") {
      await store.clearConversation(db, ctx.userId);
      const saved = await store.getSavedOpenUrl(db, ctx.userId);
      await store.setConversation(db, ctx.userId, S.SET_OPEN, {});
      const current = saved ? `Current: <code>${esc(short(saved, 200))}</code>\n\n` : "";
      await sendOrEdit(
        env, ctx,
        "🔗 <b>Set Open URL</b>\n\n" +
          `${current}Send the URL to use as your default <b>Open Link</b>. ` +
          "It only affects links you create from now on, and only your own account.",
        cancelKeyboard(),
      );
      return;
    }

    if (data === "customize" || data.startsWith("cust:")) {
      if (!(await canCustomize(env, ctx.userId, adminId))) {
        await denyCustomize(env, ctx);
        return;
      }
      if (data === "customize" || data === "cust:back") {
        await store.clearConversation(db, ctx.userId);
        await showCustomize(env, ctx);
        return;
      }
      if (data === "cust:theme") {
        const keys = Object.keys(THEMES);
        const rows = [];
        for (let i = 0; i < keys.length; i += 2) {
          rows.push(keys.slice(i, i + 2).map((k) => btn(THEMES[k].label, `cust:theme:${k}`)));
        }
        rows.push([btn("⬅️ Back", "cust:back")]);
        await sendOrEdit(env, ctx, "🎨 <b>Choose a theme</b>", keyboard(rows));
        return;
      }
      let cm = data.match(/^cust:theme:(\w+)$/);
      if (cm && isValidTheme(cm[1])) {
        await store.setUserSetting(db, ctx.userId, "theme", cm[1]);
        audit("customize_theme", ctx.userId, "-", cm[1]);
        await showCustomize(env, ctx);
        return;
      }
      if (data === "cust:channel" || data === "cust:button") {
        const isChannel = data === "cust:channel";
        await store.setConversation(db, ctx.userId, isChannel ? S.CUSTOM_CHANNEL : S.CUSTOM_BUTTON, {});
        await sendOrEdit(
          env, ctx,
          isChannel
            ? `📢 <b>Channel Name</b>\n\nSend the name to show on your gate page (max ${CHANNEL_NAME_MAX} characters), e.g. <code>@MyChannel</code>.`
            : `🔘 <b>Button Text</b>\n\nSend the text for the open button (max ${BUTTON_TEXT_MAX} characters), e.g. <code>JOIN CHANNEL</code>.`,
          cancelKeyboard(),
        );
        return;
      }
      if (data === "cust:timer") {
        const rows = [];
        for (let i = 0; i < TIMER_PRESETS.length; i += 3) {
          rows.push(TIMER_PRESETS.slice(i, i + 3).map((n) => btn(`${n}s`, `cust:timer:${n}`)));
        }
        rows.push([btn("⬅️ Back", "cust:back")]);
        await sendOrEdit(env, ctx, "⏱ <b>Choose the unlock timer</b>", keyboard(rows));
        return;
      }
      cm = data.match(/^cust:timer:(\d{1,3})$/);
      if (cm && validTimerSeconds(Number(cm[1])) !== null) {
        await store.setUserSetting(db, ctx.userId, "timer_seconds", Number(cm[1]));
        audit("customize_timer", ctx.userId, "-", cm[1]);
        await showCustomize(env, ctx);
        return;
      }
      if (data === "cust:reset") {
        await store.resetUserSettings(db, ctx.userId);
        audit("customize_reset", ctx.userId);
        await showCustomize(env, ctx);
        return;
      }
      await showCustomize(env, ctx);
      return;
    }
    if (data === "my_stats") {
      const info = await store.getUserInfo(db, ctx.userId);
      const count = info ? info.link_count : 0;
      const a = await store.getUserAnalytics(db, ctx.userId);
      const rate = a.clicks ? Math.round((a.unlocks / a.clicks) * 100) : 0;
      const lines = [
        "📊 <b>Your Statistics</b>\n",
        `Links created: <b>${count}</b>`,
        `👆 Gate visits: <b>${a.clicks}</b> (24h: ${a.clicks_24h} · 7d: ${a.clicks_7d})`,
        `🔓 Unlocks: <b>${a.unlocks}</b> (24h: ${a.unlocks_24h} · 7d: ${a.unlocks_7d})`,
        `📈 Unlock rate: <b>${rate}%</b>`,
      ];
      const top = (a.top || []).filter((r) => r.clicks > 0);
      if (top.length) {
        lines.push("\n🏆 <b>Top links</b>");
        for (const r of top) {
          lines.push(`ID ${r.id} — 👆 ${r.clicks} · 🔓 ${r.unlocks}`);
        }
      }
      if (info && count) {
        lines.push(`\nNewest link ID: <b>${info.last_id}</b>`);
        lines.push(`Last created: ${esc(info.last_created)} UTC`);
      }
      const saved = await store.getSavedOpenUrl(db, ctx.userId);
      lines.push(
        saved
          ? `Saved Open URL: <code>${esc(short(saved))}</code>`
          : "Saved Open URL: <i>not set</i>",
      );
      await sendOrEdit(env, ctx, lines.join("\n"), homeKeyboard());
      return;
    }
    if (data === "my_links" || /^ml:\d{1,6}$/.test(data)) {
      const page0 = data.startsWith("ml:") ? Number(data.slice(3)) : 0;
      const total = await store.countLinksForUser(db, ctx.userId);
      const pages = Math.max(1, Math.ceil(total / LINKS_PER_PAGE));
      const page = Math.min(Math.max(page0, 0), pages - 1);
      if (total === 0) {
        await sendOrEdit(env, ctx, "📋 <b>My Links</b>\n\nYou haven't created any links yet.", homeKeyboard());
        return;
      }
      const rows = await store.getLinksForUser(db, ctx.userId, LINKS_PER_PAGE, page * LINKS_PER_PAGE);
      const lines = [`📋 <b>Your Links</b> (${total} total)\n`];
      for (const row of rows) {
        lines.push(
          `<b>ID ${row.id}</b>\n` +
            `🔗 Open: <code>${esc(short(row.open_url))}</code>\n` +
            `🔓 Unlock: <code>${esc(short(row.unlock_url))}</code>\n` +
            `🌐 Page: ${esc(pageUrl(env.FRONTEND_BASE_URL, row.id))}\n`,
        );
      }
      const kb = keyboard([
        navRow("ml:", page, pages),
        [btn("✏️ Edit a Link", "edit_link"), btn("🗑 Delete a Link", "delete_link")],
        [btn("🏠 Main Menu", "main_menu")],
      ]);
      await sendOrEdit(env, ctx, lines.join("\n"), kb);
      return;
    }
    if (data === "edit_link") {
      await store.setConversation(db, ctx.userId, S.EDIT_CHOOSE, {});
      await sendOrEdit(env, ctx, "✏️ <b>Edit Link</b>\n\nSend the <b>ID</b> of the link you want to edit:", cancelKeyboard());
      return;
    }
    if (data === "edit_open" || data === "edit_unlock") {
      const conv = await store.getConversation(db, ctx.userId);
      if (!conv || conv.state !== S.EDIT_FIELD || conv.data.link_id == null) {
        await store.clearConversation(db, ctx.userId);
        await sendOrEdit(env, ctx, "⚠️ This session has expired. Please start again.", menu());
        return;
      }
      const field = data === "edit_open" ? "open_url" : "unlock_url";
      const fieldName = field === "open_url" ? "Open URL" : "Unlock URL";
      await store.setConversation(db, ctx.userId, S.EDIT_VALUE, {
        link_id: conv.data.link_id,
        field,
      });
      await sendOrEdit(env, ctx, `Send the new <b>${fieldName}</b>:`, cancelKeyboard());
      return;
    }
    if (data === "delete_link") {
      await store.setConversation(db, ctx.userId, S.DELETE_CHOOSE, {});
      await sendOrEdit(env, ctx, "🗑 <b>Delete Link</b>\n\nSend the <b>ID</b> of the link you want to delete:", cancelKeyboard());
      return;
    }
    if (data === "delete_confirm") {
      const conv = await store.getConversation(db, ctx.userId);
      const linkId = conv?.data?.link_id;
      await store.clearConversation(db, ctx.userId);
      if (!conv || conv.state !== S.DELETE_CONFIRM || linkId == null) {
        await sendOrEdit(env, ctx, "⚠️ This session has expired. Please start again.", menu());
        return;
      }
      const deleted = await store.deleteLink(db, linkId, ctx.userId, adminId);
      audit("delete_link", ctx.userId, linkId, deleted ? "ok" : "denied");
      await sendOrEdit(
        env, ctx,
        deleted ? `✅ Link <b>ID ${linkId}</b> deleted.` : "⚠️ Link not found.",
        menu(),
      );
      return;
    }
    // Stale / unknown button: show the menu again.
    await sendOrEdit(env, ctx, WELCOME_TEXT, menu());
    return;
  }

  // ---------- payment slip photo / PDF document ----------
  const slipDoc =
    message && message.document &&
    ((message.document.mime_type || "").startsWith("image/") ||
      message.document.mime_type === "application/pdf")
      ? message.document
      : null;
  if (message && ((Array.isArray(message.photo) && message.photo.length) || slipDoc)) {
    const conv = await store.getConversation(db, ctx.userId);
    if (!conv || conv.state !== S.PAYMENT_SLIP || !isValidPlan(conv.data.plan)) {
      await sendMessage(env, ctx.chatId, "💎 Choose a plan first with /plans, then send your payment slip (photo or PDF).", plansKeyboard());
      return;
    }
    const plan = conv.data.plan;
    await store.clearConversation(db, ctx.userId);
    const who = ctx.username ? `@${esc(ctx.username)} · ` : "";
    await tgApi(env, slipDoc ? "sendDocument" : "sendPhoto", {
      chat_id: adminId,
      ...(slipDoc
        ? { document: slipDoc.file_id }
        : { photo: message.photo[message.photo.length - 1].file_id }),
      caption:
        `🧾 <b>Payment slip</b>\n\nUser: ${who}<code>${ctx.userId}</code>\n` +
        `Plan: <b>${planLabel(plan)} — Rs. ${PLANS[plan].price.toLocaleString("en-US")}</b>`,
      parse_mode: "HTML",
      reply_markup: keyboard([
        [btn("✅ Approve", `pay:approve:${ctx.userId}:${plan}`), btn("❌ Reject", `pay:reject:${ctx.userId}:${plan}`)],
      ]),
    });
    audit("payment_slip", ctx.userId, "-", plan);
    await sendMessage(
      env, ctx.chatId,
      "🧾 <b>Slip received!</b>\n\nThe administrator will verify it and your plan will be activated shortly. You will get a message here once approved.",
    );
    return;
  }

  // ---------- text messages ----------
  if (!message || typeof message.text !== "string") return;
  const text = message.text.trim();

  if (text.startsWith("/")) {
    const [rawCmd, ...args] = text.split(/\s+/);
    const cmd = rawCmd.split("@")[0].toLowerCase();

    if (cmd === "/start") {
      await store.clearConversation(db, ctx.userId);
      if (!(await store.isAuthorized(db, ctx.userId, adminId))) {
        await sendMessage(env, ctx.chatId, RESTRICTED_TEXT, plansKeyboard());
        return;
      }
      await sendMessage(env, ctx.chatId, WELCOME_TEXT, menu());
      return;
    }
    if (cmd === "/help") return helpHandler(env, ctx, false);
    if (cmd === "/setcommands") {
      if (!(await requireAdmin())) return;
      await tgApi(env, "setMyCommands", {
        commands: [
          { command: "start", description: "Open dashboard" },
          { command: "plans", description: "View plans and subscribe" },
          { command: "myplan", description: "My subscription status" },
          { command: "help", description: "Help" },
          { command: "cancel", description: "Cancel current step" },
        ],
      });
      await sendMessage(env, ctx.chatId, "✅ Command menu updated. Tap the / button at the left of the message box.");
      return;
    }
    if (cmd === "/plans") {
      await sendMessage(env, ctx.chatId, plansText(), plansKeyboard());
      return;
    }
    if (cmd === "/myplan") {
      await sendMessage(env, ctx.chatId, await renderMyPlan(env, ctx.userId, adminId), plansKeyboard());
      return;
    }
    if (cmd === "/activate") {
      if (!(await requireAdmin())) return;
      const target = args.length === 2 ? parseTelegramId(args[0]) : null;
      const plan = (args[1] ?? "").toLowerCase();
      if (target === null || !isValidPlan(plan)) {
        await sendMessage(env, ctx.chatId, "Usage: <code>/activate &lt;telegram_id&gt; &lt;starter|pro|lifetime&gt;</code>");
        return;
      }
      if (target === adminId) {
        await sendMessage(env, ctx.chatId, OWNER_TEXT);
        return;
      }
      const { plan: effective, expiresAt } = await activateSubscription(env, target, plan, ctx.userId);
      await tgApi(env, "sendMessage", {
        chat_id: target,
        text: activationText(effective, expiresAt),
        parse_mode: "HTML",
      }).catch(() => {});
      await sendMessage(
        env, ctx.chatId,
        `✅ <code>${target}</code> activated on <b>${planLabel(effective)}</b>${expiresAt ? ` until <b>${esc(expiresAt)} UTC</b>` : " (lifetime)"}.`,
      );
      return;
    }
    if (cmd === "/plan") {
      if (!(await requireAdmin())) return;
      const target = args.length === 1 ? parseTelegramId(args[0]) : null;
      if (target === null) {
        await sendMessage(env, ctx.chatId, "Usage: <code>/plan &lt;telegram_id&gt;</code>");
        return;
      }
      const status = await store.getUserStatus(db, target);
      await sendMessage(
        env, ctx.chatId,
        `👤 <code>${target}</code> · status: ${status ? STATUS_LABEL[status] : "❔ none"}\n\n` +
          (await renderMyPlan(env, target, adminId)),
      );
      return;
    }
    if (cmd === "/cancel") {
      if (!(await store.isAuthorized(db, ctx.userId, adminId))) {
        await store.clearConversation(db, ctx.userId);
        await sendMessage(env, ctx.chatId, "❌ Cancelled.", plansKeyboard());
        return;
      }
      await store.clearConversation(db, ctx.userId);
      await sendMessage(env, ctx.chatId, "❌ Cancelled.", menu());
      return;
    }

    const adminCmds = {
      "/adduser": ["add", "/adduser <telegram_id>"],
      "/removeuser": ["remove", "/removeuser <telegram_id>"],
      "/ban": ["ban", "/ban <telegram_id>"],
      "/unban": ["unban", "/unban <telegram_id>"],
    };
    if (adminCmds[cmd]) {
      if (!(await requireAdmin())) return;
      const [action, usage] = adminCmds[cmd];
      if (args.length !== 1) {
        await sendMessage(env, ctx.chatId, `Usage: <code>${esc(usage)}</code>`);
        return;
      }
      if (action === "add") {
        const { text: promptText, markup } = await renderAddPlanPrompt(env, args[0]);
        await sendMessage(env, ctx.chatId, promptText, markup ?? menu());
        return;
      }
      await sendMessage(env, ctx.chatId, await ADMIN_ACTIONS[action](env, args[0], ctx.userId));
      return;
    }
    if (cmd === "/users") {
      if (!(await requireAdmin())) return;
      let filter = "approved";
      let page = 0;
      for (const arg of args) {
        if (["approved", "removed", "banned", "all"].includes(arg.toLowerCase())) {
          filter = arg.toLowerCase();
        } else if (/^\d{1,6}$/.test(arg) && Number(arg) > 0) {
          page = Number(arg) - 1;
        }
      }
      const { text: listText, markup } = await renderUserList(env, filter, page);
      await sendMessage(env, ctx.chatId, listText, markup);
      return;
    }
    if (cmd === "/userinfo") {
      if (!(await requireAdmin())) return;
      if (args.length !== 1) {
        await sendMessage(env, ctx.chatId, "Usage: <code>/userinfo &lt;telegram_id&gt;</code>");
        return;
      }
      const target = parseTelegramId(args[0]);
      if (target === null) {
        await sendMessage(env, ctx.chatId, INVALID_ID_TEXT);
        return;
      }
      if (target === adminId) {
        await sendMessage(env, ctx.chatId, OWNER_TEXT);
        return;
      }
      const info = await store.getUserInfo(db, target);
      if (!info) {
        await sendMessage(env, ctx.chatId, `❓ Unknown user <code>${target}</code>: no access record, links or settings.`);
        return;
      }
      const lines = [`👤 <b>User</b> <code>${target}</code>\n`];
      if (info.access) {
        lines.push(
          `Status: ${STATUS_LABEL[info.access.status]}`,
          `Added: ${esc(info.access.added_at)} UTC`,
          `Updated: ${esc(info.access.updated_at)} UTC`,
          `Added by: <code>${esc(info.access.added_by)}</code>`,
        );
      } else {
        lines.push("Status: ❔ no access record (never approved)");
      }
      lines.push(`Links: <b>${info.link_count}</b>`);
      if (info.link_count) {
        lines.push(`ID range: ${info.first_id}–${info.last_id} · last created ${esc(info.last_created)} UTC`);
      }
      lines.push(
        info.saved_open_url
          ? `Saved Open URL: <code>${esc(short(info.saved_open_url))}</code>`
          : "Saved Open URL: <i>not set</i>",
      );
      await sendMessage(env, ctx.chatId, lines.join("\n"));
      return;
    }
    if (cmd === "/stats") {
      if (!(await requireAdmin())) return;
      await sendMessage(env, ctx.chatId, renderSystemStats(await store.getSystemStats(db, adminId)));
      return;
    }
    if (cmd === "/alllinks") {
      if (!(await requireAdmin())) return;
      const arg = args[0] ?? "1";
      const page = /^\d{1,6}$/.test(arg) && Number(arg) > 0 ? Number(arg) - 1 : 0;
      const { text: listText, markup } = await renderAllLinks(env, page);
      await sendMessage(env, ctx.chatId, listText, markup);
      return;
    }
    // Unknown command falls through to stray handling below.
  }

  // Text while awaiting a payment slip: remind and keep the state.
  {
    const conv = await store.getConversation(db, ctx.userId);
    if (conv && conv.state === S.PAYMENT_SLIP) {
      await sendMessage(env, ctx.chatId, "🧾 Please send your payment slip as a <b>photo or PDF</b>, or tap Cancel.", cancelKeyboard());
      return;
    }
  }

  // Conversation steps / stray text — approved users only, checked fresh.
  if (!(await requireApproved())) return;
  const conv = await store.getConversation(db, ctx.userId);
  if (!conv) {
    await sendMessage(env, ctx.chatId, "Use the menu below, or /help.", menu());
    return;
  }

  switch (conv.state) {
    case S.CREATE_OPEN: {
      const { url, error } = validateUrl(text);
      if (error) {
        await sendMessage(env, ctx.chatId, `⚠️ ${error}\nPlease send the Open Link URL again.`, cancelKeyboard());
        return;
      }
      await store.setConversation(db, ctx.userId, S.CREATE_UNLOCK, { open_url: url });
      await sendMessage(
        env, ctx.chatId,
        "🔓 <b>Step 2/2 — Unlock Link URL</b>\n\n" +
          "Now send me the URL you want as the <b>Unlock Link</b> (revealed to visitors after they complete the steps).",
        cancelKeyboard(),
      );
      return;
    }
    case S.CREATE_UNLOCK: {
      const openUrl = conv.data.open_url;
      if (!openUrl) {
        await store.clearConversation(db, ctx.userId);
        await sendMessage(env, ctx.chatId, "⚠️ This session has expired. Please start again.", menu());
        return;
      }
      const { url: unlockUrl, error } = validateUrl(text);
      if (error) {
        await sendMessage(env, ctx.chatId, `⚠️ ${error}\nPlease send the Unlock Link URL again.`, cancelKeyboard());
        return;
      }
      if (!(await requireSubscription(env, ctx, adminId))) return;
      const linkId = await store.createLink(db, ctx.userId, openUrl, unlockUrl, adminId);
      await store.clearConversation(db, ctx.userId);
      if (linkId === null) {
        audit("create_link", ctx.userId, "-", "denied");
        await sendMessage(env, ctx.chatId, RESTRICTED_TEXT);
        return;
      }
      audit("create_link", ctx.userId, linkId);
      await sendMessage(
        env, ctx.chatId,
        "✅ <b>Link created!</b>\n\n" +
          `<b>ID:</b> ${linkId}\n` +
          `<b>Open URL:</b> <code>${esc(short(openUrl, 200))}</code>\n` +
          `<b>Unlock URL:</b> <code>${esc(short(unlockUrl, 200))}</code>\n\n` +
          `<b>Your link:</b>\n${esc(pageUrl(env.FRONTEND_BASE_URL, linkId))}\n\n` +
          "<i>Open URL saved for next time.</i>",
        afterCreateKeyboard(),
      );
      return;
    }
    case S.CHANGE_ALL_OPEN: {
      const { url, error } = validateUrl(text);
      if (error) {
        await sendMessage(env, ctx.chatId, `⚠️ ${error}\nPlease send a valid URL.`, cancelKeyboard());
        return;
      }
      const changed = await store.updateAllOpenUrls(db, ctx.userId, url, adminId);
      await store.clearConversation(db, ctx.userId);
      audit("change_all_open", ctx.userId, changed);
      await sendMessage(
        env, ctx.chatId,
        `✅ <b>Done!</b> Open URL updated on <b>${changed}</b> link(s).\n\n<code>${esc(short(url, 200))}</code>`,
        menu(),
      );
      return;
    }
    case S.SET_OPEN: {
      const { url, error } = validateUrl(text);
      if (error) {
        await sendMessage(env, ctx.chatId, `⚠️ ${error}\nPlease send a valid URL.`, cancelKeyboard());
        return;
      }
      const saved = await store.setSavedOpenUrl(db, ctx.userId, url, adminId);
      await store.clearConversation(db, ctx.userId);
      if (!saved) {
        audit("set_open_url", ctx.userId, "-", "denied");
        await sendMessage(env, ctx.chatId, RESTRICTED_TEXT);
        return;
      }
      audit("set_open_url", ctx.userId);
      await sendMessage(env, ctx.chatId, `✅ <b>Open URL saved</b>\n\n<code>${esc(short(url, 200))}</code>`, menu());
      return;
    }
    case S.EDIT_CHOOSE: {
      const linkId = parseTelegramId(text);
      if (linkId === null) {
        await sendMessage(env, ctx.chatId, "⚠️ Please send a valid numeric ID.", cancelKeyboard());
        return;
      }
      const row = await store.getLinkForUser(db, linkId, ctx.userId);
      if (!row) {
        await sendMessage(env, ctx.chatId, "⚠️ Link not found or you don't own it.", cancelKeyboard());
        return;
      }
      await store.setConversation(db, ctx.userId, S.EDIT_FIELD, { link_id: linkId });
      const kb = keyboard([
        [btn("🔗 Open URL", "edit_open"), btn("🔓 Unlock URL", "edit_unlock")],
        [btn("❌ Cancel", "cancel")],
      ]);
      await sendMessage(
        env, ctx.chatId,
        `✏️ <b>Edit Link ID ${linkId}</b>\n\n` +
          `🔗 Open: <code>${esc(short(row.open_url, 200))}</code>\n` +
          `🔓 Unlock: <code>${esc(short(row.unlock_url, 200))}</code>\n\n` +
          "Which URL do you want to change?",
        kb,
      );
      return;
    }
    case S.EDIT_VALUE: {
      const { link_id: linkId, field } = conv.data;
      if (linkId == null || (field !== "open_url" && field !== "unlock_url")) {
        await store.clearConversation(db, ctx.userId);
        await sendMessage(env, ctx.chatId, "⚠️ This session has expired. Please start again.", menu());
        return;
      }
      const { url, error } = validateUrl(text);
      if (error) {
        await sendMessage(env, ctx.chatId, `⚠️ ${error}`, cancelKeyboard());
        return;
      }
      const success = await store.updateLink(db, linkId, ctx.userId, field, url, adminId);
      await store.clearConversation(db, ctx.userId);
      audit("edit_link", ctx.userId, linkId, success ? "ok" : "denied");
      if (success) {
        const label = field === "open_url" ? "Open URL" : "Unlock URL";
        const extra = field === "open_url" ? "\n\n<i>Open URL also saved for reuse.</i>" : "";
        await sendMessage(
          env, ctx.chatId,
          `✅ <b>Updated!</b>\n\nLink ID <b>${linkId}</b>\n${label}: <code>${esc(short(url, 200))}</code>${extra}`,
          menu(),
        );
      } else {
        await sendMessage(env, ctx.chatId, "⚠️ Failed to update. Link not found.", menu());
      }
      return;
    }
    case S.DELETE_CHOOSE: {
      const linkId = parseTelegramId(text);
      if (linkId === null) {
        await sendMessage(env, ctx.chatId, "⚠️ Please send a valid numeric ID.", cancelKeyboard());
        return;
      }
      const row = await store.getLinkForUser(db, linkId, ctx.userId);
      if (!row) {
        await sendMessage(env, ctx.chatId, "⚠️ Link not found or you don't own it.", cancelKeyboard());
        return;
      }
      await store.setConversation(db, ctx.userId, S.DELETE_CONFIRM, { link_id: linkId });
      const kb = keyboard([
        [btn("🗑 Yes, delete it", "delete_confirm")],
        [btn("❌ Cancel", "cancel")],
      ]);
      await sendMessage(
        env, ctx.chatId,
        `Delete <b>ID ${linkId}</b>?\n\n` +
          `Open: <code>${esc(short(row.open_url, 200))}</code>\n` +
          `Unlock: <code>${esc(short(row.unlock_url, 200))}</code>\n\n` +
          "⚠️ The public page link will stop working. The ID is never reused.",
        kb,
      );
      return;
    }

    case S.CUSTOM_CHANNEL:
    case S.CUSTOM_BUTTON: {
      const isChannel = conv.state === S.CUSTOM_CHANNEL;
      if (!(await canCustomize(env, ctx.userId, adminId))) {
        await store.clearConversation(db, ctx.userId);
        await denyCustomize(env, ctx);
        return;
      }
      const { value, error } = sanitizeCustomText(text, isChannel ? CHANNEL_NAME_MAX : BUTTON_TEXT_MAX);
      if (error) {
        await sendMessage(env, ctx.chatId, `⚠️ ${error}`, cancelKeyboard());
        return;
      }
      await store.setUserSetting(db, ctx.userId, isChannel ? "channel_name" : "button_text", value);
      await store.clearConversation(db, ctx.userId);
      audit(isChannel ? "customize_channel" : "customize_button", ctx.userId);
      const { text: menuText, markup } = await renderCustomize(env, ctx.userId);
      await sendMessage(env, ctx.chatId, `✅ Saved: <b>${esc(value)}</b>\n\n${menuText}`, markup);
      return;
    }
    case S.ADMIN_ASK: {
      if (ctx.userId !== adminId) {
        await store.clearConversation(db, ctx.userId);
        await denyAdmin(env, ctx);
        return;
      }
      const action = conv.data.action;
      await store.clearConversation(db, ctx.userId);
      if (!ADMIN_ACTIONS[action]) {
        await sendMessage(env, ctx.chatId, WELCOME_TEXT, menu());
        return;
      }
      if (action === "add") {
        const { text: promptText, markup } = await renderAddPlanPrompt(env, text);
        await sendMessage(env, ctx.chatId, promptText, markup ?? menu());
        return;
      }
      const resultText = await ADMIN_ACTIONS[action](env, text, ctx.userId);
      await sendMessage(env, ctx.chatId, resultText, menu());
      return;
    }
    default:
      // EDIT_FIELD / DELETE_CONFIRM expect button taps; nudge with the menu.
      await sendMessage(env, ctx.chatId, "Use the buttons above, or /cancel to stop.", cancelKeyboard());
      return;
  }
}

/**
 * Daily cron: remind monthly subscribers 3 days before, 1 day before, on
 * the expiry day, and 1 day after expiry (UTC calendar dates, so each
 * reminder fires exactly once). Returns { checked, sent }.
 */
export async function sendPaymentReminders(env, nowMs = Date.now()) {
  const rows = await store.listSubscriptionsForReminders(env.DB);
  const due = selectReminders(rows, nowMs);
  let sent = 0;
  for (const sub of due) {
    try {
      await tgApi(env, "sendMessage", {
        chat_id: sub.telegram_id,
        text: paymentReminderText(sub, sub.daysLeft),
        parse_mode: "HTML",
        reply_markup: plansKeyboard(),
      });
      sent += 1;
      audit("payment_reminder", "cron", sub.telegram_id, `${sub.plan}:${sub.daysLeft}d`);
    } catch (err) {
      console.error(`payment reminder to ${sub.telegram_id} failed:`, err?.message ?? err);
    }
  }
  console.log(`cron | payment reminders checked=${rows.length} due=${due.length} sent=${sent}`);
  return { checked: rows.length, sent };
}

async function helpHandler(env, ctx, viaCallback) {
  const adminId = env.ADMIN_ID_NUM;
  let text;
  let markup;
  if (await store.isAuthorized(env.DB, ctx.userId, adminId)) {
    text =
      "❓ <b>Help</b>\n\n" +
      "🆕 <b>Create Link</b> — add an Open URL and an Unlock URL, get a shareable page link\n" +
      "📋 <b>My Links</b> — view, edit or delete your own links\n" +
      "🔗 <b>Set Open URL</b> — save the Open URL reused for new links\n" +
      "📊 <b>Statistics</b> — your link counts\n" +
      "🎨 <b>Customize</b> — gate theme, channel name, button text, timer (Pro/Lifetime)\n\n" +
      "💎 <b>Plans</b> — subscribe or renew (bank transfer / eZ Cash)\n" +
      "🧾 <b>My Plan</b> — your plan, expiry and monthly usage\n\n" +
      "Commands: /start, /help, /cancel, /plans, /myplan";
    if (ctx.userId === adminId) {
      text +=
        "\n\n<b>Administrator commands</b>\n" +
        "/adduser &lt;telegram_id&gt; — approve a user and pick their plan\n" +
        "/removeuser &lt;telegram_id&gt; — revoke access (data is kept)\n" +
        "/users [approved|removed|banned|all] [page] — list users\n" +
        "/userinfo &lt;telegram_id&gt; — user details\n" +
        "/ban &lt;telegram_id&gt; · /unban &lt;telegram_id&gt;\n" +
        "/activate &lt;telegram_id&gt; &lt;starter|pro|lifetime&gt; — activate a subscription\n" +
        "/plan &lt;telegram_id&gt; — view a user's plan\n" +
        "/stats — system statistics\n" +
        "/alllinks [page] — inspect all links";
    }
    markup = homeKeyboard();
  } else {
    text =
      "🔒 <b>Link Unlock — private bot</b>\n\n" +
      "This bot is invitation-only. To request access, send the administrator your Telegram ID:\n" +
      `<code>${ctx.userId}</code>\n\n` +
      "Or subscribe directly: send /plans, pay by bank transfer / eZ Cash, and send your slip photo.";
    markup = undefined;
  }
  if (viaCallback) {
    await sendOrEdit(env, ctx, text, markup);
  } else {
    await sendMessage(env, ctx.chatId, text, markup);
  }
}
