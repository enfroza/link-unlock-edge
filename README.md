# Link Unlock — Cloudflare Workers + D1

Private multi-user Telegram bot + gated unlock-link pages, running entirely on
Cloudflare's free tier. **No VPS, no monthly rent, no server to die and take
your data with it.**

This replaces the old Python/FastAPI/SQLite version (`enfroza/Link-Unlock`).
Same bot, same commands, same access model — plus two fixes:

1. **The gate timer is now server-enforced.** The old API returned `unlockUrl`
   in the same response as the open URL, so anyone could skip the 30s timer.
   Now `/api/config/{id}` returns only the open URL + a signed session token,
   and `/api/unlock/{id}` releases the unlock URL only after the timer has
   actually elapsed on the server.
2. **Backups from day one** (see [Backups](#backups--set-this-up-first)).

> **Fresh start note:** this is a clean deployment. Old link IDs and approved
> users from the previous VPS are gone; new IDs start from 1 and users must be
> re-approved with `/adduser`. If you ever recover an old `links.db`, the
> optional migration tooling at the bottom can import it with IDs preserved.

## How it works

```
Telegram ──webhook──▶ Cloudflare Worker ──▶ D1 (SQLite)
Visitor  ──/?id=N───▶        │  gate page + /api/config + /api/unlock
                             └─▶ https://link.kodez.dev (custom domain)
```

- **Owner** (`ADMIN_ID`) + **approved users** create links: an Open URL
  (Step 1) and an Unlock URL (revealed after the timer).
- Invitation-only, private chats only, numeric Telegram IDs, authorization
  re-checked on every update and enforced inside the SQL writes.
- Removed/banned users lose bot access instantly; their links and saved
  settings are preserved and public gate pages keep working. Re-approving
  restores everything.
- Link IDs are global AUTOINCREMENT and never reused.
- Conversation state lives in D1, so multi-step flows survive Worker restarts.

### Bot commands

Everyone: `/start`, `/help`, `/cancel` (button dashboard for create / my
links / set open URL / statistics).

Owner only: `/adduser <id>`, `/removeuser <id>`, `/ban <id>`, `/unban <id>`,
`/users [approved|removed|banned|all] [page]`, `/userinfo <id>`, `/stats`,
`/alllinks [page]`.

### Public API

| Route | Description |
|---|---|
| `GET /health` | `{ "status": "ok" }` |
| `GET /?id=N` | Gate page |
| `GET /favicon.svg` / `/manifest.webmanifest` | PWA-lite assets |
| `GET /api/config/{id}` | Start session: `openLinkUrl`, `sessionToken`, branding, steps, `timer.duration`. **No `unlockUrl`.** |
| `POST /api/session/{id}` | Alias of the above |
| `POST /api/unlock/{id}` | Body `{ "token": "..." }` → `{ "unlockUrl" }` after the timer, `403 { retryAfterSeconds }` before, `401` for bad/expired tokens |
| `POST /telegram/webhook` | Telegram updates (requires `X-Telegram-Bot-Api-Secret-Token`) |

Compatibility: `/api/config/{id}` keeps the old field names
(`openLinkUrl`, `branding`, `steps`, `timer`, `messages`) but no longer
includes `unlockUrl` — that was the bypass. Any old frontend must be updated
to call `/api/unlock/{id}`; the bundled gate page already does.

Basic per-IP rate limiting is built in for `/api/*` (best-effort, per Worker
isolate). For hard limits, add a Cloudflare **Rate Limiting rule** on
`/api/*` in the dashboard (Security → WAF → Rate limiting rules).

### Frontend

The gate page (`/?id=N`) and landing page (`/`) are served by the Worker
itself — a dark glassmorphism design in the original purple identity, fully
self-contained (no external fonts/scripts; the only external asset is the
landing-page cat GIF from `media.giphy.com`, the single host allowed in the
CSP `img-src` — the gate page makes zero external requests). It
includes skeleton loading, invalid/not-found error states, a circular +
linear countdown synced to the server timer (resyncs on `403
retryAfterSeconds`, recomputes from timestamps after tab sleep), and an
unlocked reveal with Open / Copy / Share. PWA-lite: `/favicon.svg`,
`/manifest.webmanifest`, theme-color and OG/Twitter meta are included.

The frontend deliberately contains **no bot link and no sign-in** — the bot
is private/invitation-only; only generated unlock links are public. The
landing page (no `?id=`) just says "There's no content here" with a dancing
cat GIF (still image under `prefers-reduced-motion`). No extra env vars are
needed for the frontend.

## Backups — set this up FIRST

Do this before creating real links, so you never lose data again:

1. **D1 Time Travel** is automatic: point-in-time restore for the last
   **7 days** on the free plan. Nothing to configure.
   Restore: `npx wrangler d1 time-travel restore link-unlock --timestamp=<unix>`
2. **Weekly export via GitHub Actions** — `.github/workflows/backup.yml` is
   included. Push this project to a **private** GitHub repo (the backup
   contains every URL and user ID — never make it public), then add two
   repository secrets (Settings → Secrets and variables → Actions):
   - `CLOUDFLARE_API_TOKEN` — API token with **D1: Edit** permission
     (Cloudflare dashboard → My Profile → API Tokens)
   - `CLOUDFLARE_ACCOUNT_ID` — shown in the dashboard sidebar
   It runs every Monday and can be triggered manually from the Actions tab.
   Exports are kept as artifacts for 90 days; download one occasionally, or
   extend the workflow to copy it to R2 / another private repo for permanence.
3. **Manual export anytime:**
   ```bash
   npx wrangler d1 export link-unlock --remote --output backup.sql
   ```
   Restore into a fresh database with
   `npx wrangler d1 execute link-unlock --remote --file backup.sql`.

## Deploy (fresh start)

Prerequisites: a free Cloudflare account, Node.js 18+, your bot token from
@BotFather, and your numeric Telegram ID (from @userinfobot).

```bash
npm install
npx wrangler login

# 1. Create the D1 database, then paste the printed database_id
#    into wrangler.toml (replace REPLACE_WITH_YOUR_D1_DATABASE_ID)
npx wrangler d1 create link-unlock

# 2. Apply the schema
npx wrangler d1 migrations apply link-unlock --remote

# 3. Set secrets (you will be prompted for each value)
npx wrangler secret put BOT_TOKEN        # from @BotFather
npx wrangler secret put ADMIN_ID         # your numeric Telegram ID
npx wrangler secret put WEBHOOK_SECRET   # any long random string
npx wrangler secret put TOKEN_SECRET     # another long random string
# Generate random strings with: openssl rand -hex 32

# 4. Deploy
npx wrangler deploy
```

Wrangler prints your Worker URL, e.g. `https://link-unlock.<you>.workers.dev`.
Check it: `curl https://link-unlock.<you>.workers.dev/health`

### Point Telegram at the Worker

```bash
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://link.kodez.dev/telegram/webhook",
    "secret_token": "<WEBHOOK_SECRET>",
    "allowed_updates": ["message", "callback_query"],
    "drop_pending_updates": true
  }'
```

(Use the `workers.dev` URL until the custom domain is attached.) Then send
`/start` to your bot — as the owner you get the full dashboard immediately.
Approve your users again with `/adduser <telegram_id>`; they can get their ID
by sending `/help` to the bot.

### Custom domain `link.kodez.dev`

1. Add `kodez.dev` to Cloudflare (Websites → Add a site) if it isn't there,
   and point the registrar nameservers to Cloudflare.
   **⚠️ Before switching nameservers, copy every existing DNS record** —
   especially `api.kodez.dev` and anything else your other projects use —
   into Cloudflare DNS, or those services will break. Cloudflare's import
   scan usually finds them; verify each one manually.
2. Uncomment the `routes` block in `wrangler.toml` and redeploy:
   ```toml
   routes = [ { pattern = "link.kodez.dev", custom_domain = true } ]
   ```
   SSL is automatic.
3. Make sure `FRONTEND_BASE_URL` in `wrangler.toml` matches the domain you
   actually use (`https://link.kodez.dev` by default — change it if you meant
   a different domain), redeploy, and re-run `setWebhook` with the final URL.

Generated links then look like `https://link.kodez.dev/?id=1`.

### Local development

```bash
cp .dev.vars.example .dev.vars   # fill in test values, never commit this file
npx wrangler d1 migrations apply link-unlock --local
npm run dev
npm test                          # unit + handler tests (mocked D1/Telegram)
```

### Rollback

- **Code:** `npx wrangler rollback` (or redeploy a previous version from the
  dashboard → Workers → link-unlock → Deployments).
- **Data:** D1 Time Travel (7 days) or restore a weekly export (above).
- **Bot:** point the webhook elsewhere or delete it:
  `curl "https://api.telegram.org/bot<BOT_TOKEN>/deleteWebhook"`

## Free-tier limits (plenty for this bot)

- Workers: 100,000 requests/day, 10 ms CPU per request (this bot's handlers
  are small; Telegram API calls are network waits and don't count as CPU).
- D1: 5 GB total storage (500 MB per database), 5M rows read/day,
  100k rows written/day, 7-day Time Travel.
- Limits reset daily at 00:00 UTC. If you ever outgrow them, Workers Paid is
  $5/month — still no server to babysit.

## Optional: import an old `links.db`

Only if you still have a copy of the old SQLite database:

```bash
python3 scripts/export-sqlite.py links.db > import-to-d1.sql
npx wrangler d1 execute link-unlock --remote --file import-to-d1.sql
```

This preserves link IDs, the AUTOINCREMENT high-water mark (deleted IDs stay
deleted), approved users, and saved Open URLs. Run migrations first. The
import is idempotent (upserts), so re-running it is safe.

## Project layout

```
src/index.js        Worker entrypoint: routes, gate API, rate limiting
src/telegram.js     Webhook handler: commands, buttons, conversations
src/db.js           D1 data layer (auth enforced inside SQL)
src/lib.js          URL validation, IDs, HMAC gate tokens
src/gate.js         Public frontend: gate page, landing, favicon, manifest
migrations/         D1 schema
scripts/            Optional old-database import tool
tests/              node:test suite with mocked D1 + Telegram API
.github/workflows/  Weekly D1 backup
```
