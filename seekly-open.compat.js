/**
 * NodeSeek → Seekly（Surge / Loon / Stash / Shadowrocket 版）
 *
 * 由 scripts/build-compat.mjs 根据 seekly-open.js 生成，请勿直接修改。
 * Generated from seekly-open.js by scripts/build-compat.mjs - do not edit.
 *
 * argument:
 *   Surge / Shadowrocket / Stash: "MODE=redirect" or "MODE=page"
 *   Loon: [Argument] MODE, passed as argument=[{MODE}]
 */

// Seekly sends this fixed User-Agent for every request it makes itself
// (taken from the Seekly 5.2 binary). Never redirect those.
const SEEKLY_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const POST_RE =
  /^https?:\/\/(?:www\.)?nodeseek\.com\/post-(\d+)(?:-(\d+))?\/?(?:[?#].*)?$/i;

// Shown on the landing page when Seekly does not open (most likely not installed).
const SEEKLY_DOWNLOAD = 'https://github.com/maow318/seekly-open/releases';

// Add ?seekly=0 to a post URL to view it in the browser without redirecting.
const BYPASS_RE = /[?&]seekly=0(?:&|#|$)/;

// Egern passes a Headers-like object, the other apps a plain object whose
// keys can be in any case. Returns a case-insensitive lookup that gives ''
// for a missing or unreadable header. A plain object is indexed once.
function headerReader(headers) {
  if (headers && typeof headers.get === 'function') {
    return (name) => {
      try {
        return String(headers.get(name) || '');
      } catch (e) {
        return '';
      }
    };
  }
  const byName = {};
  try {
    for (const key of Object.keys(headers || {})) byName[key.toLowerCase()] = String(headers[key] || '');
  } catch (e) {
    // Treat unreadable headers as missing.
  }
  return (name) => byName[name.toLowerCase()] || '';
}

// How a browser is asking for the post page:
//   'navigate' - a plain top-level page load (Sec-Fetch-Mode: navigate)
//   'worker'   - the same page load relayed by NodeSeek's service worker
//                (www.nodeseek.com/sw.js). Its fetch() turns the mode into
//                same-origin/cors, so only Sec-Fetch-Dest: document or an HTML
//                Accept header is left to recognise it.
//   null       - anything else: the Seekly app itself, API calls, iframes,
//                prefetches and link previews. Those are passed through untouched.
function classify(header) {
  const ua = header('User-Agent');
  if (!ua || ua === SEEKLY_UA) return null;
  // Sec-Purpose (current browsers), Purpose (older Chrome), X-Purpose (Safari
  // previews) and X-Moz (Firefox) mark loads the user did not open.
  const purpose = header('Sec-Purpose') + header('Purpose') + header('X-Purpose') + header('X-Moz');
  if (/prefetch|prerender|preview/i.test(purpose)) return null;

  const dest = header('Sec-Fetch-Dest').toLowerCase();
  const mode = header('Sec-Fetch-Mode').toLowerCase();
  const wantsHtml = /text\/html/i.test(header('Accept'));

  if (!dest && !mode) return wantsHtml ? 'navigate' : null; // no Fetch Metadata (older browsers)
  if (mode === 'navigate') return !dest || dest === 'document' ? 'navigate' : null;
  if (dest === 'document') return 'worker';
  if ((!dest || dest === 'empty') && wantsHtml) return 'worker';
  return null;
}

// A NodeSeek page as Referer means the user followed a link on the site.
// The site root and script URLs do not count: a service worker's own fetch()
// sends its script URL (…/sw.js), or only the origin under a strict
// Referrer-Policy, even for a link opened from Telegram.
const SITE_PAGE_RE = /^https?:\/\/(?:www\.)?nodeseek\.com(?::\d+)?(\/[^?#]*)/i;

function isSitePage(referer) {
  const m = referer.match(SITE_PAGE_RE);
  return !!m && m[1] !== '/' && !/\.js$/i.test(m[1]);
}

// True when the user is already reading NodeSeek in the browser and followed
// a link there: keep them in the browser instead of bouncing to Seekly.
// Links from Telegram, other apps or other sites carry Sec-Fetch-Site: none /
// cross-site and no NodeSeek Referer. A relayed ('worker') request is always
// same-origin, so only its Referer tells.
function fromSite(kind, header) {
  const site = header('Sec-Fetch-Site').toLowerCase();
  if (kind === 'navigate' && (site === 'same-origin' || site === 'same-site')) return true;
  return isSitePage(header('Referer'));
}

function bypassUrl(url) {
  const [base, hash] = url.split('#');
  const sep = base.includes('?') ? '&' : '?';
  return base + sep + 'seekly=0' + (hash !== undefined ? '#' + hash : '');
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

// The landing page. <html data-state> is one of
//   opening - just sent the browser to Seekly, waiting for the page to hide
//   opened  - the page went to the background, so Seekly took over
//   failed  - still showing after a moment: the jump was blocked or Seekly
//             is not installed
// Each state's title, icon and hint share one spot and cross-fade (opacity and
// transform only), so nothing on the page moves. The script sits at the top
// of <head> and jumps before anything is drawn. The only request data in it
// is the post ID, which POST_RE has limited to digits.
//
// It also removes NodeSeek's service worker: while that is installed, every
// post link has to start it and load this page. Without it the next link gets
// the plain 302. NodeSeek installs it again when the site is next read in the
// browser.
function landingPage({ postId, page, appUrl, webUrl }) {
  const label = `NodeSeek 帖子 #${postId}` + (page > 1 ? ` · 第 ${page} 页` : '');
  return `<!doctype html>
<html lang="zh-CN" data-state="opening">
<head>
<meta charset="utf-8">
<script>
(function () {
  var root = document.documentElement;
  var timer;
  function show(state) { root.setAttribute('data-state', state); }
  function left() { clearTimeout(timer); show('opened'); }
  // Safari hides this page once Seekly opens. Still showing a moment later
  // means the jump was blocked or Seekly is not installed.
  function open(url) {
    show('opening');
    clearTimeout(timer);
    timer = setTimeout(function () { if (!document.hidden) show('failed'); }, 2000);
    if (url) location.href = url;
  }
  document.addEventListener('visibilitychange', function () { if (document.hidden) left(); });
  window.addEventListener('pagehide', left);
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (!a) return;
    if (a.id === 'app') open();
    // Swap this page for the post, so Back does not land here again.
    else if (a.id === 'web') { e.preventDefault(); location.replace(a.href); }
  });
  try {
    navigator.serviceWorker.getRegistrations().then(function (all) {
      all.forEach(function (r) { r.unregister(); });
    }).catch(function () {});
  } catch (e) { /* no service workers here */ }
  open(${JSON.stringify(appUrl)});
})();
</script>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#f6f7f9" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#08090b" media="(prefers-color-scheme: dark)">
<title>在 Seekly 中打开</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f7f9; --surface: #fff; --fg: #0f1115; --muted: #6b7079;
          --fill: rgba(15,17,21,.06); --track: rgba(15,17,21,.08); }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #08090b; --surface: #16181c; --fg: #f3f4f6; --muted: #8d929b;
            --fill: rgba(255,255,255,.08); --track: rgba(255,255,255,.1); }
  }
  * { box-sizing: border-box; margin: 0; }
  html { background: var(--bg); -webkit-text-size-adjust: 100%; }
  body { min-height: 100vh; min-height: 100dvh; display: grid; place-items: center;
         padding: max(24px, env(safe-area-inset-top)) max(24px, env(safe-area-inset-right))
                  max(24px, env(safe-area-inset-bottom)) max(24px, env(safe-area-inset-left));
         background: var(--bg); color: var(--fg); -webkit-tap-highlight-color: transparent;
         font: 16px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; }
  main { width: 100%; max-width: 360px; text-align: center; }
  .badge { position: relative; width: 80px; height: 80px; margin: 0 auto 24px; }
  .tile { width: 100%; height: 100%; border-radius: 50%; background: var(--surface); place-items: center; }
  .tile svg { width: 34px; height: 34px; fill: none; stroke: var(--fg); stroke-width: 1.8;
              stroke-linecap: round; stroke-linejoin: round; }
  .ring { position: absolute; inset: -8px; width: 96px; height: 96px; will-change: transform;
          animation: spin .8s linear infinite; transition: opacity .2s; }
  .ring circle { fill: none; stroke-width: 2; }
  .ring .track { stroke: var(--track); }
  .ring .arc { stroke: var(--fg); stroke-linecap: round; stroke-dasharray: 60 242; }
  :root:not([data-state="opening"]) .ring { opacity: 0; animation-play-state: paused; }
  h1 { font-size: 22px; line-height: 1.3; font-weight: 600; letter-spacing: -.02em; }
  .post { margin-top: 6px; color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; }
  .hint { margin-top: 14px; color: var(--muted); font-size: 14px; }
  .hint a { color: var(--fg); font-weight: 500; text-underline-offset: 3px; }
  .actions { display: grid; gap: 10px; margin-top: 28px; }
  .btn { display: flex; align-items: center; justify-content: center; height: 50px; border-radius: 12px;
         font-weight: 600; text-decoration: none; transition: transform .15s, opacity .15s; }
  .btn:active { transform: scale(.97); opacity: .8; }
  .primary { background: var(--fg); color: var(--bg); }
  .secondary { background: var(--fill); color: var(--fg); }
  a:focus-visible { outline: 2px solid var(--fg); outline-offset: 3px; }
  .swap { display: grid; }
  .swap > * { grid-area: 1 / 1; opacity: 0; visibility: hidden; transform: translateY(4px);
              transition: opacity .2s ease, transform .2s ease, visibility 0s .2s; }
  .tile > svg { transform: scale(.6); }
  [data-state="opening"] .opening, [data-state="opened"] .opened, [data-state="failed"] .failed {
    opacity: 1; visibility: visible; transform: none; transition-delay: 0s; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (hover: hover) { .btn:hover { opacity: .85; } }
  @media (prefers-reduced-motion: reduce) {
    .ring { display: none; }
    .swap > *, .btn { transition: none; }
  }
</style>
</head>
<body>
<main aria-live="polite">
  <div class="badge" aria-hidden="true">
    <svg class="ring" viewBox="0 0 100 100"><circle class="track" cx="50" cy="50" r="48"/><circle class="arc" cx="50" cy="50" r="48"/></svg>
    <div class="tile swap">
      <svg class="opening" viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-8.5 8.5M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>
      <svg class="opened" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>
      <svg class="failed" viewBox="0 0 24 24"><path d="M12 6.5v7M12 17.5v.01"/></svg>
    </div>
  </div>
  <h1 class="swap"><span class="opening">正在打开 Seekly</span><span class="opened">已在 Seekly 中打开</span><span class="failed">没有打开 Seekly</span></h1>
  <p class="post">${label}</p>
  <p class="hint swap"><span class="opening">弹出确认框时，点「打开」</span><span class="opened">可以关闭这个页面了</span><span class="failed">浏览器拦下了跳转，或还没装 Seekly。<br><a href="${SEEKLY_DOWNLOAD}">下载 Seekly</a></span></p>
  <div class="actions">
    <a class="btn primary" id="app" href="${escapeHtml(appUrl)}">在 Seekly 中打开</a>
    <a class="btn secondary" id="web" href="${escapeHtml(webUrl)}">继续在浏览器中查看</a>
  </div>
</main>
</body>
</html>`;
}

async function handle(ctx) {
  const req = ctx.request;
  if (req.method !== 'GET') return;

  const m = req.url.match(POST_RE);
  if (!m || BYPASS_RE.test(req.url)) return;
  const header = headerReader(req.headers);
  const kind = classify(header);
  if (!kind || fromSite(kind, header)) return;

  const postId = m[1];
  const appUrl = `seekly://post/${postId}`;
  const mode = String((ctx.env && ctx.env.MODE) || 'redirect').trim().toLowerCase();

  // A 302 to seekly:// does not survive a service worker's fetch(), so a
  // relayed request always gets the page, whose script opens Seekly.
  if (mode !== 'page' && kind === 'navigate') {
    return ctx.respond({
      status: 302,
      headers: { Location: appUrl, 'Cache-Control': 'no-store' },
      body: '',
    });
  }

  return ctx.respond({
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
    body: landingPage({ postId, page: Number(m[2] || 1), appUrl, webUrl: bypassUrl(req.url) }),
  });
}

// ---- Surge / Loon / Stash / Shadowrocket adapter ----

// Accepts every shape these apps hand to $argument: "MODE=page&x=1" (Surge,
// Stash, Shadowrocket), {MODE: "page"} (Loon [Argument]), ["page"], a JSON
// string or a bare "page". An unexpanded placeholder such as "{{{MODE}}}"
// is just an unknown MODE, which the handler treats as redirect.
function parseArgument(arg) {
  const out = {};
  if (arg === undefined || arg === null) return out;
  if (Array.isArray(arg)) {
    if (arg.length) out.MODE = String(arg[0]);
    return out;
  }
  if (typeof arg === 'object') {
    for (const key of Object.keys(arg)) out[key] = String(arg[key]);
    return out;
  }
  const text = String(arg).trim();
  if (!text) return out;
  if (/^[[{]/.test(text)) {
    try {
      return parseArgument(JSON.parse(text));
    } catch (e) {
      // Not JSON after all; parse it as key=value below.
    }
  }
  if (!text.includes('=')) {
    out.MODE = text;
    return out;
  }
  for (const part of text.split('&')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const decode = (s) => {
      try {
        return decodeURIComponent(s.trim());
      } catch (e) {
        return s.trim();
      }
    };
    out[decode(part.slice(0, i))] = decode(part.slice(i + 1));
  }
  return out;
}

(async () => {
  let response;
  try {
    const req = typeof $request !== 'undefined' ? $request : {};
    await handle({
      request: {
        url: String(req.url || ''),
        method: String(req.method || 'GET').toUpperCase(),
        headers: req.headers || {},
      },
      env: parseArgument(typeof $argument !== 'undefined' ? $argument : undefined),
      respond(value) {
        response = value;
        return value;
      },
    });
  } catch (e) {
    console.log('[NodeSeek → Seekly] ' + (e && e.stack ? e.stack : e));
  }
  $done(response ? { response } : {});
})();
