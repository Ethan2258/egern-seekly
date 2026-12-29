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
  /^https?:\/\/(?:www\.)?nodeseek\.com\/post-(\d+)(?:-(\d+))?\/?(?:\?([^#\r\n]*))?(?:#.*)?$/i;

// Shown on the landing page when Seekly does not open (most likely not installed).
const SEEKLY_DOWNLOAD = 'https://github.com/maow318/seekly-open/releases';

// Add ?seekly=0 to a post URL to view it in the browser without redirecting.
const BYPASS_RE = /(?:^|&)seekly=0(?:&|$)/;

// Match only a NodeSeek origin, optionally followed by a page path.
const SITE_PAGE_RE = /^https?:\/\/(?:www\.)?nodeseek\.com(?::\d+)?(\/[^?#]*)?(?:[?#]|$)/i;

// Egern passes a Headers-like object, the other apps a plain object whose
// keys can be in any case. Returns a case-insensitive lookup that gives ''
// for a missing or unreadable header. Index names only: never read unrelated
// values such as cookies, even when a client exposes them via getters.
function headerReader(headers) {
  let byName;
  try {
    if (!headers || typeof headers.get !== 'function') {
      byName = Object.create(null);
      for (const key of Object.keys(headers || {})) byName[key.toLowerCase()] = key;
    }
  } catch (e) {
    return () => '';
  }
  return (name) => {
    try {
      if (!byName) return String(headers.get(name) || '');
      const key = byName[name];
      return key ? String(headers[key] || '') : '';
    } catch (e) {
      return '';
    }
  };
}

// Used only for ambiguous requests. Require an explicit HTML media range
// and ignore ranges the client has opted out of with q=0.
function acceptsHtml(value) {
  return value.split(',').some((range) =>
    /^\s*text\/html\s*(?:;|$)/i.test(range) && !/;\s*q\s*=\s*0(?:\.0*)?\s*(?:;|$)/i.test(range));
}

// How a browser is asking for the post page:
//   'navigate' - a plain top-level page load (Sec-Fetch-Mode: navigate)
//   'worker'   - the same page load relayed by NodeSeek's service worker
//                (www.nodeseek.com/sw.js). Its fetch() may change the mode
//                to same-origin/cors, or leave navigate but lose the destination.
//   null       - anything else: the Seekly app itself, API calls, iframes,
//                prefetches and link previews. Those are passed through untouched.
function classify(header) {
  const ua = header('user-agent');
  if (!ua || ua === SEEKLY_UA) return null;
  // Sec-Purpose (current browsers), Purpose (older Chrome), X-Purpose (Safari
  // previews) and X-Moz (Firefox) mark loads the user did not open.
  const purpose = header('sec-purpose') + header('purpose') + header('x-purpose') + header('x-moz');
  if (/prefetch|prerender|preview/i.test(purpose)) return null;

  const dest = header('sec-fetch-dest').toLowerCase();
  const mode = header('sec-fetch-mode').toLowerCase();
  if (mode === 'navigate') {
    if (!dest || dest === 'document') return 'navigate';
    // WebKit's fetch(event.request) can preserve navigate but send empty.
    // Require the worker's own referrer to avoid capturing ordinary clicks.
    if (dest !== 'empty') return null;
    const ref = header('referer').match(SITE_PAGE_RE);
    return ref && ref[1] === '/sw.js' && acceptsHtml(header('accept')) ? 'worker' : null;
  }
  if (dest === 'document') return 'worker';

  // A worker may rebuild the request without a destination. Do not mistake
  // ordinary cross-site fetches or AJAX calls for a relayed navigation.
  if (dest && dest !== 'empty') return null;
  if (mode && mode !== 'same-origin' && mode !== 'cors') return null;
  if (!acceptsHtml(header('accept')) || /^xmlhttprequest$/i.test(header('x-requested-with'))) return null;
  if (!dest && !mode) return 'navigate'; // older browsers
  return header('sec-fetch-site').toLowerCase() === 'cross-site' ? null : 'worker';
}

// True when the user is already reading NodeSeek in the browser and followed
// a link there: keep them in the browser instead of bouncing to Seekly.
// Links from Telegram, other apps or other sites carry Sec-Fetch-Site: none /
// cross-site and no NodeSeek Referer. A relayed ('worker') request is always
// same-origin, so only its Referer tells.
function fromSite(kind, header) {
  if (kind === 'navigate') {
    const site = header('sec-fetch-site').toLowerCase();
    if (site === 'same-origin' || site === 'same-site') return true;
  }
  const m = header('referer').match(SITE_PAGE_RE);
  if (!m) return false;
  // Only a worker can send its own script or the bare origin here even
  // when the link came from Telegram. A regular home-page click stays put.
  return kind === 'navigate' || (!!m[1] && m[1] !== '/' && m[1] !== '/sw.js');
}

function bypassUrl(url, query) {
  const hash = url.indexOf('#');
  const end = hash < 0 ? url.length : hash;
  const sep = query === undefined ? '?' : query && !query.endsWith('&') ? '&' : '';
  return url.slice(0, end) + sep + 'seekly=0' + url.slice(end);
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

// The landing page. <html data-state> is one of
//   opening - just sent the browser to Seekly, waiting for the page to hide
//   opened  - the page went to the background during an attempt
//   failed  - still showing after a moment: the jump was blocked or Seekly
//             is not installed
// Each state's title, icon and hint share one spot and cross-fade (opacity and
// transform only), so nothing on the page moves. The script sits at the top
// of <head> and jumps before anything is drawn. The only request data in it
// is the post ID, which POST_RE has limited to digits.
//
// Only the redirect fallback needs to remove NodeSeek's worker for future
// direct 302s. Explicit page mode leaves browser registrations alone.
function landingPage({ postId, page, appUrl, webUrl, removeWorker }) {
  const label = `NodeSeek 帖子 #${postId}` + (page > 1 ? ` · 第 ${page} 页` : '');
  return `<!doctype html>
<html lang="zh-CN" data-state="failed">
<head>
<meta charset="utf-8">
<script>
(function () {
  var root = document.documentElement;
  var timer = null;
  var started = false;
  // A worker can replace the network Referer with its own script URL.
  // The document may still know which page the user actually clicked on.
  var stay = window.top !== window.self || ${SITE_PAGE_RE}.test(document.referrer);
  function show(state) { root.setAttribute('data-state', state); }
  function stop() { clearTimeout(timer); timer = null; }
  function left() {
    if (timer === null) return;
    stop();
    show('opened');
  }
  function open(url) {
    show('opening');
    stop();
    timer = setTimeout(function () {
      timer = null;
      show(document.hidden ? 'opened' : 'failed');
    }, 2000);
    if (url) location.href = url;
  }
  function start() {
    if (stay || started || document.hidden) return;
    started = true;${removeWorker ? `
    try {
      navigator.serviceWorker.getRegistration().then(function (r) {
        if (!r || !r.active) return;
        var script = new URL(r.active.scriptURL);
        if (script.origin === location.origin && script.pathname === '/sw.js') return r.unregister();
      }).catch(function () {});
    } catch (e) { /* no service workers here */ }` : ''}
    open(${JSON.stringify(appUrl)});
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) left(); else start();
  });
  window.addEventListener('pagehide', left);
  document.addEventListener('DOMContentLoaded', function () {
    var web = document.getElementById('web');
    // Fragments are not sent in HTTP requests. Update the link itself so
    // long-press and opening in a new tab also preserve the reply anchor.
    if (location.hash) web.hash = location.hash;
    if (stay) location.replace(web.href);
  });
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (!a) return;
    if (a.id === 'app') open();
    // Swap this page for the post, so Back does not land here again.
    else if (a.id === 'web') { e.preventDefault(); stop(); location.replace(a.href); }
  });
  start();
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
  main { min-width: 0; width: 100%; max-width: 360px; text-align: center; overflow-wrap: anywhere; }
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
  <h1 class="swap"><span class="opening">正在打开 Seekly</span><span class="opened">已尝试打开 Seekly</span><span class="failed">没有打开 Seekly？</span></h1>
  <p class="post">${label}</p>
  <p class="hint swap"><span class="opening">弹出确认框时，点「打开」</span><span class="opened">如果已看到帖子，可以关闭此页</span><span class="failed">点下方按钮重试，或继续在浏览器里看帖。<br><a href="${SEEKLY_DOWNLOAD}" rel="noreferrer">下载 Seekly</a></span></p>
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
  if (!m || (m[3] && BYPASS_RE.test(m[3]))) return;
  const header = headerReader(req.headers);
  const kind = classify(header);
  if (!kind || fromSite(kind, header)) return;

  const postId = m[1];
  const appUrl = `seekly://post/${postId}`;
  const env = ctx.env;
  const mode = String((env && env.MODE) || 'redirect').trim().toLowerCase();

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
    body: landingPage({
      postId, page: Number(m[2] || 1), appUrl,
      webUrl: bypassUrl(req.url, m[3]),
      removeWorker: mode !== 'page',
    }),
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
      // Most requests pass through without needing the module arguments.
      get env() {
        return parseArgument(typeof $argument !== 'undefined' ? $argument : undefined);
      },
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
