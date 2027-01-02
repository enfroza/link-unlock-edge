// Public frontend served by the Worker: gate page (/?id=N) + landing page (/).
// 2027-grade and self-contained: no external fonts, scripts or styles. The
// only external asset anywhere is the dancing-cat GIF on the landing page
// (media.giphy.com, allowed in the CSP img-src); the gate page itself makes
// zero external requests. The unlock URL is never embedded in this page: the browser gets
// a signed session token from /api/config/{id} (open URL only), waits out
// the server-enforced timer, then POSTs the token to /api/unlock/{id}.

const LOCK_SVG = `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2.5" fill="currentColor" opacity=".92"/><path d="M8 10.5V7.8a4 4 0 0 1 8 0v2.7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="15.2" r="1.7" fill="#150826"/><path d="M12 16.4v1.6" stroke="#150826" stroke-width="1.7" stroke-linecap="round"/></svg>`;

export function faviconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#a855f7"/><stop offset=".55" stop-color="#7c3aed"/><stop offset="1" stop-color="#4f46e5"/></linearGradient></defs><rect width="64" height="64" rx="15" fill="#0d0518"/><rect x="13" y="27" width="38" height="26" rx="6" fill="url(#g)"/><path d="M22 27v-6a10 10 0 0 1 20 0v6" fill="none" stroke="url(#g)" stroke-width="5.5" stroke-linecap="round"/><circle cx="32" cy="39" r="4.2" fill="#150826"/><path d="M32 42v4" stroke="#150826" stroke-width="3.6" stroke-linecap="round"/></svg>`;
}

export function manifestJson(baseUrl) {
  return JSON.stringify({
    name: "Link Unlock",
    short_name: "Link Unlock",
    description: "Secure content gate — complete the steps to unlock your link.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#07030f",
    theme_color: "#7c3aed",
    icons: [
      { src: "/favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    ],
    id: baseUrl || "/",
  });
}

function head({ title, description, baseUrl, indexable, path = "/", jsonLd }) {
  const base = String(baseUrl ?? "").replace(/\/+$/, "");
  const ogImage = base ? `${base}/favicon.svg` : "/favicon.svg";
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#7c3aed">
<meta name="color-scheme" content="dark">
${indexable ? "" : '<meta name="robots" content="noindex, nofollow">'}
<meta name="description" content="${description}">
<meta name="keywords" content="Kodez, Kodez Link, Link Unlock, gated link, link locker, content gate, Telegram link bot, link shortener gate, Sri Lanka">
<meta name="author" content="KODEZ">
${indexable && base ? `<link rel="canonical" href="${base}${path}">` : ""}
${jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd)}</script>` : ""}
<meta property="og:type" content="website">
<meta property="og:site_name" content="Kodez Link Unlock">
<meta property="og:url" content="${base}${path}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:image" content="${ogImage}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${description}">
<meta name="twitter:image" content="${ogImage}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="manifest" href="/manifest.webmanifest">
<title>${title}</title>`;
}

function appJsonLd(baseUrl) {
  const base = String(baseUrl ?? "https://link.kodez.dev").replace(/\/+$/, "");
  return {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "Kodez Link Unlock",
    alternateName: ["Link Unlock", "Kodez Link"],
    url: base + "/",
    applicationCategory: "UtilitiesApplication",
    operatingSystem: "Telegram, Web",
    description: "Kodez Link Unlock is a gated-link service for Telegram channel admins. Create secure unlock links, protect your content behind steps, and track visits and unlocks.",
    brand: { "@type": "Brand", name: "KODEZ" },
    offers: [
      { "@type": "Offer", name: "Starter", price: "490", priceCurrency: "LKR", url: base + "/pricing" },
      { "@type": "Offer", name: "Pro", price: "990", priceCurrency: "LKR", url: base + "/pricing" },
      { "@type": "Offer", name: "Lifetime", price: "5900", priceCurrency: "LKR", url: base + "/pricing" },
    ],
  };
}

const BASE_CSS = `
:root{
  color-scheme:dark;
  --bg:#07030f; --ink:#f4f0ff; --muted:#a79fc4; --faint:#6f6795;
  --violet:#a855f7; --violet2:#7c3aed; --indigo:#4f46e5; --cyan:#22d3ee;
  --ok:#34d399; --err:#fb7185;
  --glass:rgba(24,14,48,.62); --glass2:rgba(255,255,255,.045);
  --line:rgba(var(--accent-rgb),.28);
  --accent-rgb:168,85,247; --deep-rgb:124,58,237;
  --grad-a:#c084fc; --grad-b:#818cf8; --btn-a:#9333ea; --btn-c:#6366f1;
  --blob-b:var(--blob-b); --blob-c:var(--blob-c); --glow1:var(--glow1); --glow2:var(--glow2);
  --card-tint:var(--card-tint); --card-deep:var(--card-deep);
  --accent-soft:#d8b4fe; --accent-pale:#e9d5ff; --line-soft:rgba(255,255,255,.09);
  --radius:26px;
  --font:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
}
*{box-sizing:border-box;margin:0;padding:0}
html{scroll-behavior:smooth}
body{
  min-height:100dvh;font-family:var(--font);color:var(--ink);background:var(--bg);
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;overflow-x:hidden;
}
::selection{background:rgba(var(--accent-rgb),.45)}
a{color:inherit}
button{font-family:inherit}
:focus-visible{outline:2px solid var(--cyan);outline-offset:3px;border-radius:8px}

/* ---- animated aurora backdrop ---- */
.backdrop{position:fixed;inset:0;z-index:-2;overflow:hidden;background:
  radial-gradient(1100px 640px at 50% -12%,var(--glow1) 0%,transparent 60%),
  radial-gradient(900px 560px at 88% 108%,var(--glow2) 0%,transparent 55%),
  linear-gradient(180deg,#0b0518 0%,#07030f 55%,#05020b 100%)}
.blob{position:absolute;border-radius:50%;filter:blur(70px);opacity:.55;will-change:transform}
.blob.a{width:52vmax;height:52vmax;left:-14vmax;top:-22vmax;background:radial-gradient(circle at 35% 35%,var(--violet2),transparent 65%);animation:drift1 26s ease-in-out infinite alternate}
.blob.b{width:44vmax;height:44vmax;right:-16vmax;top:6vmax;background:radial-gradient(circle at 60% 40%,var(--blob-b),transparent 65%);opacity:.32;animation:drift2 32s ease-in-out infinite alternate}
.blob.c{width:40vmax;height:40vmax;left:22vmax;bottom:-24vmax;background:radial-gradient(circle at 50% 50%,var(--blob-c),transparent 65%);opacity:.36;animation:drift1 38s ease-in-out infinite alternate-reverse}
@keyframes drift1{from{transform:translate(0,0) scale(1)}to{transform:translate(6vmax,4vmax) scale(1.12)}}
@keyframes drift2{from{transform:translate(0,0) scale(1.08)}to{transform:translate(-5vmax,6vmax) scale(.94)}}
.grid-overlay{position:absolute;inset:0;
  background-image:linear-gradient(rgba(var(--accent-rgb),.055) 1px,transparent 1px),linear-gradient(90deg,rgba(var(--accent-rgb),.055) 1px,transparent 1px);
  background-size:54px 54px;
  -webkit-mask-image:radial-gradient(ellipse 90% 70% at 50% 32%,#000 30%,transparent 78%);
          mask-image:radial-gradient(ellipse 90% 70% at 50% 32%,#000 30%,transparent 78%)}
.noise{position:absolute;inset:0;opacity:.05;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)' opacity='.9'/%3E%3C/svg%3E")}

/* ---- header ---- */
.topbar{
  position:sticky;top:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:14px;
  padding:calc(12px + env(safe-area-inset-top)) clamp(16px,4vw,34px) 12px;
  background:linear-gradient(180deg,rgba(9,4,22,.82),rgba(9,4,22,.45) 75%,transparent);
  backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
}
.brand{display:flex;align-items:center;gap:10px;text-decoration:none;font-weight:800;font-size:19px;letter-spacing:.2px}
.brand .mark{width:30px;height:30px;color:var(--violet);filter:drop-shadow(0 0 10px rgba(var(--accent-rgb),.65))}
.brand .mark svg{width:100%;height:100%;display:block}
.brand em{font-style:normal;background:linear-gradient(92deg,var(--grad-a),var(--grad-b));-webkit-background-clip:text;background-clip:text;color:transparent}
.create-link{display:inline-flex;align-items:center;gap:7px;padding:9px 16px;border-radius:999px;text-decoration:none;
  font-size:13.5px;font-weight:800;color:#fff;white-space:nowrap;
  background:linear-gradient(92deg,var(--violet2),var(--indigo));
  border:1px solid rgba(var(--accent-rgb),.55);box-shadow:0 8px 24px rgba(var(--deep-rgb),.45)}
.create-link:hover{filter:brightness(1.12)}
.create-link svg{width:15px;height:15px}

.wrap{width:100%;max-width:560px;margin:0 auto;padding:clamp(14px,4vw,30px) clamp(14px,4vw,22px) calc(34px + env(safe-area-inset-bottom))}
.footer{margin-top:26px;text-align:center;color:var(--faint);font-size:12.5px;line-height:1.7}
.footer a{color:var(--muted);text-decoration:none}
.footer a:hover{color:var(--accent-pale)}

@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation-duration:.001s!important;animation-iteration-count:1!important;transition-duration:.001s!important;scroll-behavior:auto!important}
}
`;

const GATE_CSS = `
.badge-row{display:flex;justify-content:center;margin:8px 0 18px}
.badge{display:inline-flex;align-items:center;gap:9px;padding:8px 18px;border-radius:999px;
  border:1px solid var(--line);background:rgba(var(--deep-rgb),.13);color:var(--accent-soft);
  font-size:11.5px;font-weight:800;letter-spacing:2.6px;text-transform:uppercase}
.badge .dot{width:7px;height:7px;border-radius:50%;background:var(--violet);box-shadow:0 0 12px var(--violet);animation:pulse 2.2s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.78)}}

.card{
  position:relative;border-radius:var(--radius);padding:clamp(26px,6vw,40px) clamp(20px,5.5vw,36px);
  background:linear-gradient(165deg,var(--card-tint),var(--glass) 42%,var(--card-deep));
  border:1px solid var(--line);
  box-shadow:0 30px 80px rgba(0,0,0,.6),0 0 60px rgba(var(--deep-rgb),.16),inset 0 1px 0 rgba(255,255,255,.09);
  backdrop-filter:blur(18px) saturate(1.3);-webkit-backdrop-filter:blur(18px) saturate(1.3);
  animation:rise .65s cubic-bezier(.2,.9,.25,1) both}
@keyframes rise{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}

/* glowing lock emblem with animated rings */
.emblem{position:relative;width:132px;height:132px;margin:2px auto 20px;display:grid;place-items:center}
.emblem .ring{position:absolute;inset:0;border-radius:50%;border:1px solid rgba(var(--accent-rgb),.35)}
.emblem .ring.r2{inset:14px;border-color:rgba(var(--accent-rgb),.22);border-style:dashed;animation:spin 26s linear infinite}
.emblem .ring.r3{inset:28px;border-color:rgba(var(--accent-rgb),.4)}
.emblem .halo{position:absolute;inset:24px;border-radius:50%;
  background:radial-gradient(circle,rgba(var(--accent-rgb),.4),rgba(var(--deep-rgb),.12) 62%,transparent 72%);
  animation:breathe 3.4s ease-in-out infinite}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes breathe{0%,100%{transform:scale(1);opacity:.85}50%{transform:scale(1.09);opacity:1}}
.emblem .core{position:relative;width:64px;height:64px;border-radius:50%;display:grid;place-items:center;color:var(--accent-pale);
  background:linear-gradient(150deg,rgba(var(--accent-rgb),.5),rgba(var(--deep-rgb),.45));
  border:1px solid rgba(var(--accent-rgb),.55);
  box-shadow:0 0 34px rgba(var(--accent-rgb),.55),inset 0 1px 0 rgba(255,255,255,.35)}
.emblem .core svg{width:32px;height:32px}
.emblem.unlocked .core{background:linear-gradient(150deg,rgba(52,211,153,.55),rgba(5,150,105,.45));
  border-color:rgba(110,231,183,.6);box-shadow:0 0 38px rgba(52,211,153,.55),inset 0 1px 0 rgba(255,255,255,.35);color:#d1fae5}
.emblem.unlocked .halo{background:radial-gradient(circle,rgba(52,211,153,.4),rgba(5,150,105,.12) 62%,transparent 72%)}

h1{font-size:clamp(30px,8vw,40px);font-weight:900;letter-spacing:1.5px;text-align:center;line-height:1.08}
h1 .grad{background:linear-gradient(92deg,var(--grad-a),var(--violet) 45%,var(--grad-b));-webkit-background-clip:text;background-clip:text;color:transparent}
.sub{text-align:center;color:var(--muted);margin:12px auto 6px;font-size:15.5px;line-height:1.6;max-width:400px}
.divider{height:1px;margin:24px 0;background:linear-gradient(90deg,transparent,var(--line),transparent)}

.step-label{display:flex;align-items:center;gap:10px;font-size:12px;font-weight:800;letter-spacing:2.2px;
  text-transform:uppercase;color:var(--grad-a);margin:20px 0 12px}
.step-label::after{content:"";flex:1;height:1px;background:linear-gradient(90deg,var(--line),transparent)}
.step-label .n{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;font-size:11px;letter-spacing:0;
  border:1px solid var(--line);background:rgba(var(--deep-rgb),.18);color:var(--accent-pale);flex:none}
.step-label.done{color:var(--ok)}
.step-label.done .n{background:rgba(52,211,153,.18);border-color:rgba(52,211,153,.5);color:#a7f3d0}

.btn{
  position:relative;width:100%;min-height:58px;padding:16px 20px;border:0;border-radius:16px;cursor:pointer;
  display:flex;align-items:center;justify-content:center;gap:11px;
  font-size:16.5px;font-weight:900;letter-spacing:1.6px;text-transform:uppercase;color:#fff;
  transition:transform .16s,box-shadow .2s,filter .2s,background .25s;overflow:hidden;-webkit-tap-highlight-color:transparent}
.btn svg{width:20px;height:20px;flex:none}
.btn.primary{background:linear-gradient(94deg,var(--btn-a),var(--violet2) 48%,var(--btn-c));
  box-shadow:0 14px 36px rgba(var(--deep-rgb),.45),inset 0 1px 0 rgba(255,255,255,.35)}
.btn.primary::after{content:"";position:absolute;inset:0;
  background:linear-gradient(105deg,transparent 35%,rgba(255,255,255,.32) 50%,transparent 65%);
  transform:translateX(-120%);animation:sheen 3.6s ease-in-out infinite}
@keyframes sheen{0%,55%{transform:translateX(-120%)}85%,100%{transform:translateX(120%)}}
.btn.primary:hover:not(:disabled){transform:translateY(-2px);filter:brightness(1.1);box-shadow:0 20px 44px rgba(var(--deep-rgb),.55),inset 0 1px 0 rgba(255,255,255,.35)}
.btn.primary:active:not(:disabled){transform:translateY(0) scale(.99)}
.btn.success{background:linear-gradient(94deg,#059669,#10b981 55%,#34d399);
  box-shadow:0 14px 36px rgba(16,185,129,.4),inset 0 1px 0 rgba(255,255,255,.35)}
.btn.success:hover:not(:disabled){transform:translateY(-2px);filter:brightness(1.08)}
.btn:disabled{background:rgba(255,255,255,.055);color:#7d739f;cursor:not-allowed;
  border:1px solid var(--line-soft);box-shadow:none}
.btn:disabled::after{display:none}
.btn .spin{width:19px;height:19px;border-radius:50%;border:2.5px solid rgba(255,255,255,.3);
  border-top-color:#fff;animation:spin .8s linear infinite;flex:none}

/* progress panel */
.panel{margin-top:16px;border:1px solid var(--line-soft);border-radius:18px;padding:16px 18px;
  background:var(--glass2);display:flex;align-items:center;gap:16px}
.ring-wrap{position:relative;width:74px;height:74px;flex:none}
.ring-wrap svg{width:100%;height:100%;transform:rotate(-90deg)}
.ring-track{fill:none;stroke:rgba(255,255,255,.09);stroke-width:6}
.ring-fill{fill:none;stroke:url(#ringGrad);stroke-width:6;stroke-linecap:round;
  stroke-dasharray:201.06;stroke-dashoffset:201.06;transition:stroke-dashoffset .25s linear;
  filter:drop-shadow(0 0 6px rgba(var(--accent-rgb),.7))}
.ring-num{position:absolute;inset:0;display:grid;place-items:center;font-weight:900;font-size:19px}
.ring-num small{font-size:10px;color:var(--muted);font-weight:700;letter-spacing:1px}
.panel-main{flex:1;min-width:0}
.panel-row{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:14.5px}
.panel-row .lbl{color:#cdc4ee;display:flex;align-items:center;gap:8px;font-weight:600}
.panel-row .count{font-weight:900;color:var(--accent-pale);font-variant-numeric:tabular-nums}
.bar{height:7px;border-radius:99px;background:rgba(255,255,255,.08);overflow:hidden;margin:11px 0}
.bar>i{display:block;height:100%;width:0%;border-radius:99px;
  background:linear-gradient(90deg,var(--violet),var(--grad-b),var(--cyan));transition:width .25s linear;
  box-shadow:0 0 14px rgba(var(--accent-rgb),.65)}
.verify-line{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:14px}
.verify-line svg{width:16px;height:16px;flex:none;color:var(--grad-a)}
.verify-line b{color:var(--accent-pale);font-variant-numeric:tabular-nums}
.check{display:inline-grid;place-items:center;width:19px;height:19px;border-radius:50%;flex:none;
  border:1.5px solid rgba(255,255,255,.22);color:transparent;transition:all .3s}
.check svg{width:11px;height:11px}
.check.on{background:rgba(52,211,153,.2);border-color:var(--ok);color:#a7f3d0;animation:pop .45s cubic-bezier(.2,1.6,.4,1)}
@keyframes pop{0%{transform:scale(.4)}60%{transform:scale(1.3)}100%{transform:scale(1)}}

.status{margin-top:18px;text-align:center;font-size:14.5px;line-height:1.6;color:var(--muted);min-height:23px}
.status.error{color:var(--err)}
.status.success{color:#6ee7b7;font-weight:700}

/* skeleton */
.skel{border-radius:14px;background:linear-gradient(100deg,rgba(255,255,255,.05) 40%,rgba(255,255,255,.13) 50%,rgba(255,255,255,.05) 60%);
  background-size:200% 100%;animation:shimmer 1.4s linear infinite}
@keyframes shimmer{to{background-position:-200% 0}}
.skel.btn-s{height:58px}.skel.panel-s{height:106px;margin-top:16px}.skel.line{height:15px;margin:14px auto 0;max-width:280px}

/* error / not-found state */
.state-icon{width:76px;height:76px;margin:6px auto 18px;border-radius:50%;display:grid;place-items:center;
  background:rgba(251,113,133,.12);border:1px solid rgba(251,113,133,.45);color:#fda4af;
  box-shadow:0 0 34px rgba(251,113,133,.25)}
.state-icon svg{width:36px;height:36px}
.state-title{text-align:center;font-size:26px;font-weight:900;letter-spacing:.4px}
.state-sub{text-align:center;color:var(--muted);margin:12px auto 24px;line-height:1.65;font-size:15px;max-width:380px}
.btn.ghost{background:rgba(var(--deep-rgb),.14);border:1px solid var(--line);color:var(--accent-pale);text-decoration:none}
.btn.ghost:hover{background:rgba(var(--deep-rgb),.26);transform:translateY(-1px)}
.btn + .btn{margin-top:12px}

/* unlocked reveal */
.reveal{margin-top:22px;border:1px solid rgba(52,211,153,.4);border-radius:18px;padding:18px;
  background:linear-gradient(160deg,rgba(52,211,153,.13),rgba(255,255,255,.03));
  animation:rise .55s cubic-bezier(.2,.9,.25,1) both}
.reveal h2{font-size:17px;font-weight:900;display:flex;align-items:center;gap:9px;color:#a7f3d0}
.reveal h2 svg{width:20px;height:20px}
.reveal .url{margin:13px 0 15px;padding:12px 14px;border-radius:12px;background:rgba(0,0,0,.35);
  border:1px solid var(--line-soft);font-size:13.5px;color:var(--accent-soft);word-break:break-all;line-height:1.55;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.reveal-actions{display:grid;grid-template-columns:1.35fr 1fr 1fr;gap:10px}
.mini-btn{min-height:50px;padding:12px 10px;border-radius:13px;cursor:pointer;border:1px solid var(--line);
  background:rgba(var(--deep-rgb),.16);color:var(--accent-pale);font-weight:800;font-size:13.5px;letter-spacing:.6px;
  display:flex;align-items:center;justify-content:center;gap:7px;text-decoration:none;
  transition:transform .15s,background .18s;-webkit-tap-highlight-color:transparent}
.mini-btn svg{width:16px;height:16px;flex:none}
.mini-btn:hover{transform:translateY(-1px);background:rgba(var(--deep-rgb),.3)}
.mini-btn.go{background:linear-gradient(94deg,#059669,#10b981);border-color:transparent;color:#fff;
  box-shadow:0 10px 26px rgba(16,185,129,.38)}
.mini-btn.go:hover{filter:brightness(1.1)}
@media (max-width:420px){.reveal-actions{grid-template-columns:1fr 1fr}.mini-btn.go{grid-column:1/-1}}
.hidden{display:none!important}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}


.channel-name{text-align:center;font-weight:800;font-size:17px;margin-top:10px;color:var(--accent-soft);letter-spacing:.3px}
`;

const LANDING_CSS = `
.hero{text-align:center;padding:clamp(26px,7vw,52px) 0 8px;animation:rise .65s cubic-bezier(.2,.9,.25,1) both}
.hero h1{font-size:clamp(34px,9.5vw,50px)}
.hero .sub{font-size:16.5px;max-width:440px}
.cat-wrap{position:relative;width:min(360px,86vw);margin:26px auto 8px}
.cat-wrap::before{content:"";position:absolute;inset:-14% -10%;border-radius:50%;z-index:-1;
  background:radial-gradient(circle,rgba(168,85,247,.38),rgba(124,58,237,.1) 58%,transparent 72%);
  filter:blur(18px);animation:breathe 3.4s ease-in-out infinite}
.cat{display:block;width:100%;height:auto;aspect-ratio:1/1;object-fit:cover;border-radius:24px;
  border:1px solid var(--line);
  background:linear-gradient(160deg,rgba(124,58,237,.28),rgba(24,14,48,.75));
  box-shadow:0 26px 64px rgba(0,0,0,.55),0 0 52px rgba(124,58,237,.28),inset 0 1px 0 rgba(255,255,255,.12);
  color:#d8b4fe;font-size:15px;font-weight:700;text-align:center}
`;

const ICONS = {
  telegram: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M21.9 4.4 19 19.1c-.2 1-.8 1.2-1.7.8l-4.6-3.4-2.2 2.1c-.3.3-.5.5-1 .5l.4-4.7L18.4 7c.4-.3-.1-.5-.6-.2L7.4 13.4 2.9 12c-1-.3-1-1 .2-1.4l17.6-6.8c.8-.3 1.5.2 1.2.6Z"/></svg>`,
  external: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M19 13.5V19a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 19V7A1.5 1.5 0 0 1 5.5 5.5H11"/></svg>`,
  clock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>`,
  check: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12.5 10 18 19.5 6.5"/></svg>`,
  alert: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 4 2.8 20h18.4L12 4Z" stroke-linejoin="round"/><path d="M12 10v4.5"/><circle cx="12" cy="17.4" r=".4" fill="currentColor"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/></svg>`,
  share: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="12" r="2.6"/><circle cx="17.5" cy="5.5" r="2.6"/><circle cx="17.5" cy="18.5" r="2.6"/><path d="m8.4 10.8 6.7-4M8.4 13.2l6.7 4"/></svg>`,
  shield: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 5 5.6v5.6c0 4.6 3 7.7 7 9.3 4-1.6 7-4.7 7-9.3V5.6L12 3Z"/><path d="m9 11.6 2.2 2.2L15.4 9.6"/></svg>`,
  bolt: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13 2 4.5 13.5H11L9.8 22 18.5 10H12L13 2Z"/></svg>`,
  link: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 13.5a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 1 0-6.4-6.4l-1.7 1.7"/><path d="M13.5 10.5a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 1 0 6.4 6.4l1.7-1.7"/></svg>`,
  users: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8.5" r="3.5"/><path d="M3 20c.6-3.3 3-5 6-5s5.4 1.7 6 5"/><path d="M16 5.6a3.5 3.5 0 0 1 0 5.8M17.8 15.4c1.8.7 2.9 2.2 3.2 4.6"/></svg>`,
  refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.7"/><path d="M20 3.5V8h-4.5"/></svg>`,
  home: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 11 8-7 8 7"/><path d="M6 9.5V20h12V9.5"/></svg>`,
};

function chrome({ main }) {
  return `<div class="backdrop" aria-hidden="true">
  <div class="blob a"></div><div class="blob b"></div><div class="blob c"></div>
  <div class="grid-overlay"></div><div class="noise"></div>
</div>
<header class="topbar">
  <a class="brand" href="/" aria-label="Link Unlock home">
    <span class="mark">${LOCK_SVG}</span><span><em>Link</em> Unlock</span>
  </a>
  <a class="create-link" href="/pricing">${LOCK_SVG} Create Link</a>
</header>
${main}`;
}

function footer() {
  return `<footer class="footer">
  Link Unlock — Secure Content Gate<br>
  Protected links, released only after server-verified steps.<br>
  <a href="/pricing">Pricing</a> · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a>
</footer>`;
}

export function gatePageHtml(opts = {}) {
  const main = `<main class="wrap">
  <div class="badge-row"><span class="badge"><span class="dot"></span>Secure Content Gate</span></div>

  <section class="card" aria-labelledby="gateTitle">
    <div class="emblem" id="emblem" aria-hidden="true">
      <span class="ring"></span><span class="ring r2"></span><span class="ring r3"></span>
      <span class="halo"></span>
      <span class="core">${LOCK_SVG}</span>
    </div>
    <h1 id="gateTitle">UNLOCK <span class="grad">LINK</span></h1>
    <p class="sub" id="gateSub">Complete the actions below to unlock the content</p>
    <p class="channel-name hidden" id="channelName"></p>

    <!-- loading skeleton -->
    <div id="loadingState" aria-hidden="true">
      <div class="divider"></div>
      <div class="skel btn-s"></div>
      <div class="skel panel-s"></div>
      <div class="skel line"></div>
    </div>

    <!-- error state -->
    <div id="errorState" class="hidden" role="alert">
      <div class="divider"></div>
      <div class="state-icon">${ICONS.alert}</div>
      <h2 class="state-title" id="errorTitle">Link not found</h2>
      <p class="state-sub" id="errorSub">This unlock link doesn't exist or may have been deleted.</p>
      <a class="btn ghost" href="/">${ICONS.home} Go to homepage</a>
      <button class="btn ghost hidden" id="retryBtn" type="button">${ICONS.refresh} Try again</button>
    </div>

    <!-- main flow -->
    <div id="flowState" class="hidden">
      <div class="divider"></div>

      <div class="step-label" id="step1Label"><span class="n" id="step1Num">1</span>Step 1 — Visit Link</div>
      <button class="btn primary" id="openBtn" type="button" disabled>${ICONS.external}<span id="openBtnText">Open Link</span></button>

      <div class="panel" aria-label="Unlock progress">
        <div class="ring-wrap" aria-hidden="true">
          <svg viewBox="0 0 74 74">
            <defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stop-color="#a855f7" id="ringStopA"/><stop offset="1" stop-color="#22d3ee" id="ringStopB"/>
            </linearGradient></defs>
            <circle class="ring-track" cx="37" cy="37" r="32"></circle>
            <circle class="ring-fill" id="ringFill" cx="37" cy="37" r="32"></circle>
          </svg>
          <div class="ring-num"><span id="ringNum">–</span></div>
        </div>
        <div class="panel-main">
          <div class="panel-row">
            <span class="lbl"><span class="check" id="actionCheck">${ICONS.check}</span>Actions Completed</span>
            <span class="count" id="actionCount">0/1</span>
          </div>
          <div class="bar" role="progressbar" id="progressBar" aria-label="Verification progress"
               aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i id="barFill"></i></div>
          <div class="verify-line">${ICONS.clock}<span id="verifyText">Waiting to start…</span></div>
        </div>
      </div>

      <div class="step-label" id="step2Label"><span class="n" id="step2Num">2</span>Step 2 — Unlock Content</div>
      <button class="btn primary" id="unlockBtn" type="button" disabled>
        ${LOCK_SVG.replace("<svg", '<svg width="20" height="20"')}<span id="unlockBtnText">Complete Steps to Unlock</span>
      </button>

      <div class="reveal hidden" id="revealBox">
        <h2>${ICONS.check} Your content is unlocked</h2>
        <div class="reveal-actions">
          <a class="mini-btn go" id="revealOpen" href="#" target="_blank" rel="noopener">${ICONS.external} Open Content</a>
        </div>
      </div>
    </div>

    <p class="status" id="status" aria-live="polite"></p>
    <p class="sr-only" id="srStatus" aria-live="assertive"></p>
  </section>
  ${footer()}
</main>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
${head({
  title: "Link Unlock — Secure Content Gate",
  description: "Complete the steps to unlock your content. Server-verified secure link gate.",
  baseUrl: opts.baseUrl,
  indexable: false,
})}
<style>${BASE_CSS}${GATE_CSS}</style>
</head>
<body>
${chrome({ main })}
<script>
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var loadingState = $("loadingState"), errorState = $("errorState"), flowState = $("flowState");
  var errorTitle = $("errorTitle"), errorSub = $("errorSub"), retryBtn = $("retryBtn");
  var openBtn = $("openBtn"), unlockBtn = $("unlockBtn"), unlockBtnText = $("unlockBtnText");
  var statusEl = $("status"), srStatus = $("srStatus"), emblem = $("emblem");
  var ringFill = $("ringFill"), ringNum = $("ringNum"), barFill = $("barFill"), progressBar = $("progressBar");
  var verifyText = $("verifyText"), actionCheck = $("actionCheck"), actionCount = $("actionCount");
  var step1Label = $("step1Label"), step1Num = $("step1Num"), step2Label = $("step2Label"), step2Num = $("step2Num");
  var revealBox = $("revealBox"), revealOpen = $("revealOpen");

  var CIRC = 201.06;
  var id = new URLSearchParams(location.search).get("id");
  var session = null;        // { openLinkUrl, sessionToken, timer:{duration} }
  var duration = 30;
  var startedAt = 0;         // ms timestamp when the verifying countdown began
  var readyAt = 0;           // ms timestamp when the server timer elapses (client estimate)
  var tickTimer = null;
  var opened = false;
  var unlockedUrl = null;
  var lastAnnounced = -1;

  function announce(msg) { srStatus.textContent = msg; }
  function setStatus(msg, cls) {
    statusEl.textContent = msg || "";
    statusEl.className = "status" + (cls ? " " + cls : "");
  }
  function show(el) { el.classList.remove("hidden"); }
  function hide(el) { el.classList.add("hidden"); }

  function showError(title, sub, canRetry) {
    hide(loadingState); hide(flowState); show(errorState);
    errorTitle.textContent = title;
    errorSub.textContent = sub;
    if (canRetry) show(retryBtn); else hide(retryBtn);
    setStatus("");
    announce(title + ". " + sub);
    document.title = title + " — Link Unlock";
  }

  function setProgress(fraction, remainingSec) {
    var pct = Math.max(0, Math.min(1, fraction));
    ringFill.style.strokeDashoffset = String(CIRC * (1 - pct));
    barFill.style.width = (pct * 100).toFixed(1) + "%";
    progressBar.setAttribute("aria-valuenow", String(Math.round(pct * 100)));
    if (remainingSec === null) {
      ringNum.textContent = "–";
    } else if (remainingSec > 0) {
      ringNum.innerHTML = remainingSec + "<small>s</small>";
    } else {
      ringNum.textContent = "✓";
    }
  }

  function fetchSession() {
    return fetch("/api/config/" + encodeURIComponent(id), {
      headers: { "Accept": "application/json" },
      cache: "no-store"
    }).then(function (r) {
      if (r.status === 404) { var e = new Error("notfound"); e.code = 404; throw e; }
      if (r.status === 429) { var e2 = new Error("ratelimit"); e2.code = 429; throw e2; }
      if (!r.ok) { var e3 = new Error("server"); e3.code = r.status; throw e3; }
      return r.json();
    });
  }

  var THEMES = {
    purple: null,
    ocean: {"--bg":"#030b18","--violet":"#38bdf8","--violet2":"#0284c7","--indigo":"#2563eb","--cyan":"#22d3ee","--accent-rgb":"56,189,248","--deep-rgb":"2,132,199","--grad-a":"#7dd3fc","--grad-b":"#60a5fa","--btn-a":"#0ea5e9","--btn-c":"#3b82f6","--blob-b":"#0891b2","--blob-c":"#1d4ed8","--glow1":"#0a2a52","--glow2":"#06203f","--card-tint":"rgba(8,47,92,.55)","--card-deep":"rgba(3,17,36,.78)","--accent-soft":"#bae6fd","--accent-pale":"#e0f2fe","--glass":"rgba(8,32,56,.62)","--muted":"#9db8d4","--faint":"#647e9c","--ink":"#eef7ff"},
    emerald: {"--bg":"#02120b","--violet":"#34d399","--violet2":"#059669","--indigo":"#0d9488","--cyan":"#2dd4bf","--accent-rgb":"52,211,153","--deep-rgb":"5,150,105","--grad-a":"#6ee7b7","--grad-b":"#5eead4","--btn-a":"#10b981","--btn-c":"#14b8a6","--blob-b":"#65a30d","--blob-c":"#0f766e","--glow1":"#06402a","--glow2":"#04291c","--card-tint":"rgba(6,60,40,.55)","--card-deep":"rgba(2,26,18,.78)","--accent-soft":"#a7f3d0","--accent-pale":"#d1fae5","--glass":"rgba(6,40,28,.62)","--muted":"#9fc4b2","--faint":"#648274","--ink":"#ecfdf5"},
    crimson: {"--bg":"#16030a","--violet":"#fb7185","--violet2":"#e11d48","--indigo":"#be123c","--cyan":"#fda4af","--accent-rgb":"251,113,133","--deep-rgb":"225,29,72","--grad-a":"#fda4af","--grad-b":"#f472b6","--btn-a":"#f43f5e","--btn-c":"#db2777","--blob-b":"#b91c1c","--blob-c":"#9d174d","--glow1":"#4c0a1e","--glow2":"#33061a","--card-tint":"rgba(80,10,32,.55)","--card-deep":"rgba(34,4,16,.78)","--accent-soft":"#fecdd3","--accent-pale":"#ffe4e6","--glass":"rgba(52,10,26,.62)","--muted":"#c4a0ab","--faint":"#8a6873","--ink":"#fff1f2"},
    sunset: {"--bg":"#170a02","--violet":"#fb923c","--violet2":"#ea580c","--indigo":"#dc2626","--cyan":"#fbbf24","--accent-rgb":"251,146,60","--deep-rgb":"234,88,12","--grad-a":"#fdba74","--grad-b":"#f87171","--btn-a":"#f97316","--btn-c":"#ef4444","--blob-b":"#db2777","--blob-c":"#b45309","--glow1":"#52250a","--glow2":"#3a1506","--card-tint":"rgba(92,40,8,.55)","--card-deep":"rgba(38,16,3,.78)","--accent-soft":"#fed7aa","--accent-pale":"#ffedd5","--glass":"rgba(56,28,8,.62)","--muted":"#cbb09a","--faint":"#8f7460","--ink":"#fff7ed"},
    black: {"--bg":"#000000","--violet":"#e5e5e5","--violet2":"#525252","--indigo":"#404040","--cyan":"#d4d4d4","--accent-rgb":"212,212,212","--deep-rgb":"82,82,82","--grad-a":"#f5f5f5","--grad-b":"#a3a3a3","--btn-a":"#737373","--btn-c":"#262626","--blob-b":"#262626","--blob-c":"#171717","--glow1":"#1c1c1c","--glow2":"#111111","--card-tint":"rgba(38,38,38,.55)","--card-deep":"rgba(10,10,10,.82)","--accent-soft":"#e5e5e5","--accent-pale":"#fafafa","--glass":"rgba(20,20,20,.66)","--muted":"#a3a3a3","--faint":"#737373","--ink":"#fafafa"},
    pink: {"--bg":"#18030f","--violet":"#f472b6","--violet2":"#db2777","--indigo":"#c026d3","--cyan":"#f9a8d4","--accent-rgb":"244,114,182","--deep-rgb":"219,39,119","--grad-a":"#f9a8d4","--grad-b":"#e879f9","--btn-a":"#ec4899","--btn-c":"#d946ef","--blob-b":"#9333ea","--blob-c":"#be185d","--glow1":"#4a0a30","--glow2":"#330822","--card-tint":"rgba(82,12,52,.55)","--card-deep":"rgba(36,4,24,.78)","--accent-soft":"#fbcfe8","--accent-pale":"#fce7f3","--glass":"rgba(54,10,38,.62)","--muted":"#c9a3bb","--faint":"#8d6b80","--ink":"#fdf2f8"},
    gold: {"--bg":"#161003","--violet":"#facc15","--violet2":"#ca8a04","--indigo":"#b45309","--cyan":"#fde68a","--accent-rgb":"250,204,21","--deep-rgb":"202,138,4","--grad-a":"#fde047","--grad-b":"#f59e0b","--btn-a":"#eab308","--btn-c":"#d97706","--blob-b":"#92400e","--blob-c":"#a16207","--glow1":"#453005","--glow2":"#2e1f04","--card-tint":"rgba(74,52,6,.55)","--card-deep":"rgba(32,22,2,.78)","--accent-soft":"#fef08a","--accent-pale":"#fef9c3","--glass":"rgba(48,36,8,.62)","--muted":"#c9bb96","--faint":"#8d8062","--ink":"#fefce8"}
  };
  function applyTheme(name) {
    var vars = THEMES[name];
    if (!vars) return;
    var root = document.documentElement;
    for (var k in vars) root.style.setProperty(k, vars[k]);
    var a = $("ringStopA"), b = $("ringStopB");
    if (a) a.setAttribute("stop-color", vars["--violet"]);
    if (b) b.setAttribute("stop-color", vars["--cyan"]);
  }
  function applySession(data) {
    session = data;
    duration = (data.timer && data.timer.duration) ||
      data.unlockAvailableInSeconds || 30;
    if (data.branding) {
      applyTheme(data.branding.theme);
      var cn = $("channelName");
      if (cn && data.branding.channelName) {
        cn.textContent = data.branding.channelName;
        cn.classList.remove("hidden");
      }
    }
    var obt = $("openBtnText");
    if (obt && data.steps && data.steps.openButtonText) {
      obt.textContent = data.steps.openButtonText;
    }
  }

  function load() {
    hide(errorState); hide(flowState); show(loadingState);
    setStatus("Loading your secure link…");
    fetchSession().then(function (data) {
      applySession(data);
      hide(loadingState); show(flowState);
      openBtn.disabled = false;
      verifyText.innerHTML = "Timer starts when you open the link.";
      setProgress(0, duration);
      setStatus("Tap OPEN LINK to begin. Your content unlocks after a short verification.");
      announce("Link ready. Step 1: open the link.");
    }).catch(function (e) {
      if (e.code === 404) {
        showError("Link not found",
          "This unlock link doesn't exist or may have been deleted by its owner. Check the link and try again.", false);
      } else if (e.code === 429) {
        showError("Too many requests",
          "You've made a lot of requests in a short time. Wait a minute, then try again.", true);
      } else {
        showError("Something went wrong",
          "We couldn't load this link. Check your connection and try again.", true);
      }
    });
  }

  if (!id || !/^[0-9]{1,19}$/.test(id)) {
    showError("Invalid link",
      "This link is incomplete or malformed. Make sure you copied the full URL, including the ID.", false);
    return;
  }

  retryBtn.addEventListener("click", load);
  load();

  openBtn.addEventListener("click", function () {
    if (!session || opened) return;
    opened = true;
    openBtn.disabled = true;
    openBtn.innerHTML = '<span class="spin" aria-hidden="true"></span><span>Opening…</span>';

    // Open a blank tab synchronously (popup blockers), then start a FRESH
    // server session so the full timer runs from the moment Step 1 is done,
    // and navigate the tab to the open URL.
    var tab = window.open("about:blank", "_blank");
    fetchSession().then(function (data) {
      applySession(data);
      if (tab) { try { tab.opener = null; } catch (e) {} tab.location = session.openLinkUrl; }
      else window.open(session.openLinkUrl, "_blank", "noopener");
    }).catch(function () {
      // Fresh session failed — fall back to the session from page load.
      if (tab) { try { tab.opener = null; } catch (e) {} tab.location = session.openLinkUrl; }
      else window.open(session.openLinkUrl, "_blank", "noopener");
    }).then(beginCountdown);
  });

  function beginCountdown() {
    openBtn.innerHTML = ${JSON.stringify(ICONS.check)} + "<span>Link Opened</span>";
    openBtn.classList.remove("primary"); openBtn.classList.add("success");
    step1Label.classList.add("done"); step1Num.textContent = "✓";
    actionCheck.classList.add("on"); actionCount.textContent = "1/1";
    startedAt = Date.now();
    readyAt = startedAt + duration * 1000;
    lastAnnounced = -1;
    setStatus("Step 1 complete. Keep this tab open while we verify…");
    announce("Step 1 complete. Verifying for " + duration + " seconds.");
    tick();
    clearInterval(tickTimer);
    tickTimer = setInterval(tick, 200);
  }

  function tick() {
    // Always recompute from timestamps — correct after tab sleep/hidden.
    var now = Date.now();
    var remainingMs = Math.max(0, readyAt - now);
    var remaining = Math.ceil(remainingMs / 1000);
    var fraction = duration > 0 ? 1 - remainingMs / (duration * 1000) : 1;
    setProgress(fraction, remaining);
    if (remaining > 0) {
      verifyText.innerHTML = "Verifying… <b>" + remaining + "s</b> remaining";
      unlockBtnText.textContent = "Please wait " + remaining + "s…";
      if (remaining <= 5 && remaining !== lastAnnounced) {
        lastAnnounced = remaining;
        announce(remaining + " seconds remaining.");
      }
    } else {
      clearInterval(tickTimer);
      verifyText.innerHTML = "<b>Verification complete.</b> Your content is ready.";
      unlockBtn.disabled = false;
      unlockBtn.classList.remove("primary"); unlockBtn.classList.add("success");
      unlockBtnText.textContent = "Unlock Content";
      setStatus("Ready! Tap UNLOCK CONTENT to reveal your link.", "success");
      announce("Verification complete. You can now unlock your content.");
    }
  }

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && opened && !unlockedUrl && readyAt) tick();
  });

  unlockBtn.addEventListener("click", function () {
    if (!session || unlockedUrl) return;
    unlockBtn.disabled = true;
    unlockBtnText.textContent = "Unlocking…";
    fetch("/api/unlock/" + encodeURIComponent(id), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: session.sessionToken }),
      cache: "no-store"
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        return { status: r.status, body: j };
      });
    }).then(function (res) {
      if (res.status === 200 && res.body.unlockUrl) {
        reveal(res.body.unlockUrl);
      } else if (res.status === 403 && res.body.retryAfterSeconds) {
        // Server clock is the source of truth — resync and keep waiting.
        var extra = res.body.retryAfterSeconds;
        readyAt = Date.now() + extra * 1000;
        startedAt = readyAt - duration * 1000;
        unlockBtn.classList.remove("success"); unlockBtn.classList.add("primary");
        setStatus("Almost there — the server needs a few more seconds.");
        announce("Please wait " + extra + " more seconds.");
        tick();
        clearInterval(tickTimer);
        tickTimer = setInterval(tick, 200);
      } else if (res.status === 404) {
        showError("Link not found",
          "This link was deleted while you were unlocking it.", false);
      } else if (res.status === 429) {
        unlockBtn.disabled = false;
        unlockBtnText.textContent = "Unlock Content";
        setStatus("Too many attempts. Wait a minute and tap unlock again.", "error");
      } else {
        // Expired/invalid session — offer a clean restart of the flow.
        showError("Session expired",
          "Your unlock session expired. Reload to start a fresh session — Step 1 will need to be repeated.", true);
      }
    }).catch(function () {
      unlockBtn.disabled = false;
      unlockBtnText.textContent = "Unlock Content";
      setStatus("Network error. Check your connection and tap unlock again.", "error");
      announce("Network error. Please try again.");
    });
  });

  function reveal(url) {
    unlockedUrl = url;
    clearInterval(tickTimer);
    setProgress(1, 0);
    emblem.classList.add("unlocked");
    step2Label.classList.add("done"); step2Num.textContent = "✓";
    unlockBtn.disabled = true;
    unlockBtn.innerHTML = ${JSON.stringify(ICONS.check)} + "<span>Unlocked</span>";
    revealOpen.href = url;
    show(revealBox);
    var tab = window.open(url, "_blank", "noopener");
    if (tab) {
      setStatus("Link unlocked successfully. Your content opened in a new tab.", "success");
    } else {
      setStatus("Link unlocked successfully. Tap Open Content to continue.", "success");
    }
    announce("Success. Your content is unlocked.");
    document.title = "Unlocked — Link Unlock";
    revealOpen.focus({ preventScroll: false });
  }

})();
</script>
</body>
</html>`;
}

export function landingPageHtml(opts = {}) {
  const main = `<main class="wrap">
  <section class="hero">
    <div class="badge-row"><span class="badge"><span class="dot"></span>Secure Content Gate</span></div>
    <h1>There's no <span class="grad">content</span> here</h1>
    <div class="cat-wrap">
      <picture>
        <source media="(prefers-reduced-motion: reduce)" srcset="https://media.giphy.com/media/gXXFrjHFJIMoqKr8UT/200w_s.gif">
        <img class="cat" src="https://media.giphy.com/media/gXXFrjHFJIMoqKr8UT/200w.gif"
             alt="A cat dancing" width="360" height="360" decoding="async" fetchpriority="high">
      </picture>
    </div>
    <p class="sub">Just a dancing cat. 🐱<br>
      This is a private link gateway — if you received an unlock link, open it directly to continue.</p>
  </section>
  ${footer()}
</main>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
${head({
  title: "Kodez Link Unlock — Gated Links for Telegram Admins",
  description: "Kodez Link Unlock: create secure gated links for Telegram. Protect content behind unlock steps, track visits and unlocks. Plans from Rs. 490/month.",
  baseUrl: opts.baseUrl,
  indexable: true,
  path: "/",
  jsonLd: appJsonLd(opts.baseUrl),
})}
<style>${BASE_CSS}${GATE_CSS}${LANDING_CSS}</style>
</head>
<body>
${chrome({ main })}
</body>
</html>`;
}

export function legalPageHtml(kind, opts = {}) {
  const isTerms = kind === "terms";
  const title = isTerms ? "Terms and Conditions" : "Privacy Policy";
  const body = isTerms ? `
    <h2>1. The service</h2>
    <p>Link Unlock is a private, invitation-only tool that lets approved users create gated links. A visitor completes the steps shown on the gate page before the destination link is released. Access is granted at the operator's discretion and may be withdrawn at any time.</p>
    <h2>2. Your content, your responsibility</h2>
    <p>You are solely responsible for every link you create and for the content it leads to. Link Unlock does not host, store, or review destination content; it only stores the URLs you provide. You must have the legal right to share anything you link to.</p>
    <h2>3. Prohibited use</h2>
    <p>You may not use Link Unlock to distribute content that is illegal, infringes copyright or other rights, contains malware or phishing, or harms others. Links or accounts that break these rules may be removed or banned without notice.</p>
    <h2>4. Subscriptions and payments</h2>
    <p>Paid plans, where offered, are billed for the period shown at purchase. Access ends when the paid period ends unless renewed. Payments are generally non-refundable once access has been granted, except where required by law or where the service was unavailable for a substantial part of the paid period.</p>
    <h2>5. Availability</h2>
    <p>The service is provided "as is" without warranties. We work to keep it available but do not guarantee uninterrupted operation, and we are not liable for losses caused by downtime, link removal, or third-party services.</p>
    <h2>6. Changes</h2>
    <p>These terms may be updated from time to time. Continued use of the service after an update means you accept the updated terms.</p>
    <h2>7. Contact</h2>
    <p>Questions about these terms can be sent to the operator through the Telegram channel @KodezLK.</p>`
  : `
    <h2>What we store</h2>
    <p>For approved users we store your Telegram user ID, your account status, and the links you create (the step URL and destination URL). For visitors we process standard technical data such as IP address and browser information to operate the gate, prevent abuse, and enforce the unlock timer.</p>
    <h2>What we do not do</h2>
    <p>We do not sell personal data. Destination content is not hosted by Link Unlock; following an unlocked link takes you to a third-party site with its own privacy practices.</p>
    <h2>Cookies and storage</h2>
    <p>The gate page may use minimal browser storage needed for the unlock flow to work. Advertising partners, where enabled, may use their own cookies under their own policies.</p>
    <h2>Data removal</h2>
    <p>Approved users can ask the operator to delete their links and account data through the Telegram channel @KodezLK. Removed data may remain in backups for a limited period.</p>
    <h2>Purpose and legal basis</h2>
    <p>We process this data only to provide the Link Unlock service: creating and operating gated links, managing subscriptions and payments, preventing abuse, and enforcing the unlock timer. This processing is based on your use of the service and, where applicable, your consent.</p>
    <h2>Retention</h2>
    <p>Account and link data is kept while your account is active. Gate visit and unlock statistics are kept in aggregate form to show link owners their counts. Data is deleted when an account is removed, subject to limited backup retention.</p>
    <h2>Third parties</h2>
    <p>The service runs on Cloudflare (hosting and database) and interacts with Telegram (the bot). These providers process data on our behalf under their own security measures. Data may be processed on servers outside Sri Lanka as part of this hosting.</p>
    <h2>Your data, your questions</h2>
    <p>You can ask what data we hold about you, or ask for it to be corrected or deleted, by contacting the operator through the Telegram channel @KodezLK. We handle personal data in line with Sri Lanka's Personal Data Protection Act.</p>
    <h2>Changes</h2>
    <p>This policy may be updated from time to time; the current version is always available on this page.</p>`;
  const main = `<main class="wrap">
  <section class="hero" style="text-align:left">
    <h1 style="font-size:2rem">${title}</h1>
    <p class="sub" style="text-align:left">Last updated: 2 January 2027</p>
    <div class="legal">${body}</div>
  </section>
  ${footer()}
</main>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
${head({ title: `${title} — Link Unlock`, description: `${title} for the Link Unlock gated link service.`, baseUrl: opts.baseUrl, indexable: true, path: isTerms ? "/terms" : "/privacy" })}
<style>${BASE_CSS}${GATE_CSS}.legal h2{font-size:1.1rem;margin:1.4rem 0 .4rem}.legal p{color:#c9c9d6;line-height:1.65;margin:.4rem 0}</style>
</head>
<body>
${chrome({ main })}
</body>
</html>`;
}

const PRICING_CSS = `
.plans{display:grid;gap:16px;margin-top:26px;text-align:left}
.plan{border-radius:22px;padding:24px 22px;background:linear-gradient(165deg,rgba(46,24,92,.55),var(--glass) 45%,rgba(13,7,32,.78));
  border:1px solid var(--line);box-shadow:0 22px 55px rgba(0,0,0,.5)}
.plan.pop{border-color:rgba(192,132,252,.75);box-shadow:0 22px 55px rgba(0,0,0,.5),0 0 44px rgba(124,58,237,.28)}
.plan .tag{display:inline-block;padding:5px 12px;border-radius:999px;border:1px solid var(--line);
  background:rgba(124,58,237,.16);color:#d8b4fe;font-size:11px;font-weight:800;letter-spacing:2px;text-transform:uppercase}
.plan h2{font-size:1.35rem;margin:14px 0 4px}
.plan .price{font-size:2rem;font-weight:900;margin:6px 0 2px}
.plan .price span{font-size:.95rem;font-weight:600;color:var(--muted)}
.plan ul{list-style:none;margin:14px 0 18px;color:#d6d0ee;line-height:1.9;font-size:15px}
.plan ul li::before{content:"✓ ";color:var(--ok);font-weight:800}
.plan .join{display:block;text-align:center;padding:14px;border-radius:14px;text-decoration:none;font-weight:800;color:#fff;
  background:linear-gradient(92deg,var(--violet2),var(--indigo));border:1px solid rgba(192,132,252,.55)}
.plan .join:hover{filter:brightness(1.12)}
.steps{margin-top:28px;text-align:left;color:#d6d0ee;line-height:1.75;font-size:15px}
.steps h2{color:var(--ink);font-size:1.15rem;margin-bottom:8px}
.steps ol{padding-left:20px}
`;

export function pricingPageHtml(opts = {}) {
  const bot = "https://t.me/KZAdminBot";
  const main = `<main class="wrap">
  <section class="hero">
    <div class="badge-row"><span class="badge"><span class="dot"></span>Create your own links</span></div>
    <h1>Link Unlock <span class="grad">Pricing</span></h1>
    <p class="sub">Gate your content behind a secure unlock page.<br>
      Pick a plan, then contact the admin on Telegram <a href="${bot}" target="_blank" rel="noopener">@KZAdminBot</a>.</p>
    <div class="plans">
      <section class="plan">
        <span class="tag">Starter</span>
        <h2>Starter</h2>
        <p class="price">Rs. 490 <span>/ month</span></p>
        <ul><li>200 unlock links per month</li><li>Secure server-verified gate</li><li>Works for Telegram channels &amp; file sharing</li></ul>
        <a class="join" href="${bot}" target="_blank" rel="noopener">Contact Admin — Starter</a>
      </section>
      <section class="plan pop">
        <span class="tag">Most popular</span>
        <h2>Pro</h2>
        <p class="price">Rs. 990 <span>/ month</span></p>
        <ul><li>Unlimited unlock links</li><li>Gate customization — themes, channel name, button text, timer</li><li>Secure server-verified gate</li><li>Best for active channel admins</li></ul>
        <a class="join" href="${bot}" target="_blank" rel="noopener">Contact Admin — Pro</a>
      </section>
      <section class="plan">
        <span class="tag">One-time</span>
        <h2>Lifetime</h2>
        <p class="price">Rs. 5,900 <span>once</span></p>
        <ul><li>Unlimited unlock links</li><li>Gate customization — themes, channel name, button text, timer</li><li>No monthly payments, ever</li><li>Pay once, use forever</li></ul>
        <a class="join" href="${bot}" target="_blank" rel="noopener">Contact Admin — Lifetime</a>
      </section>
    </div>
    <div class="steps">
      <h2>How to join</h2>
      <ol>
        <li>Message the admin on <a href="${bot}" target="_blank" rel="noopener">@KZAdminBot</a> on Telegram.</li>
        <li>Tell the admin which plan you want — Starter, Pro or Lifetime.</li>
        <li>Pay by bank transfer or eZ Cash using the details the admin sends you.</li>
        <li>Send your payment slip photo to the admin — your plan is activated after approval.</li>
        <li>The admin will give you access to the Link Unlock bot — tap <b>Create Link</b> and start gating your content.</li>
      </ol>
    </div>
  </section>
  ${footer()}
</main>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
${head({
  title: "Pricing — Kodez Link Unlock",
  description: "Kodez Link Unlock plans: Starter Rs. 490/month (200 links), Pro Rs. 990/month (unlimited), Lifetime Rs. 5,900. Contact the admin @KZAdminBot on Telegram to join.",
  baseUrl: opts.baseUrl,
  indexable: true,
  path: "/pricing",
  jsonLd: appJsonLd(opts.baseUrl),
})}
<style>${BASE_CSS}${GATE_CSS}${LANDING_CSS}${PRICING_CSS}</style>
</head>
<body>
${chrome({ main })}
</body>
</html>`;
}
