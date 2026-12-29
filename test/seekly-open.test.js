import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import handler from '../seekly-open.js';

const SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const SEEKLY_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const NAVIGATE = { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' };
const RELAYED = { ...NAVIGATE, 'Sec-Fetch-Mode': 'same-origin', 'Sec-Fetch-Site': 'same-origin' };
const COMPAT = readFileSync(new URL('../seekly-open.compat.js', import.meta.url), 'utf8');

// Runs the script like Egern does and returns what it answered (undefined = passed through).
async function runEgern(url, { headers = NAVIGATE, method = 'GET', env, plainHeaders = false } = {}) {
  let response;
  const ctx = {
    request: { url, method, headers: plainHeaders ? headers : new Headers(headers) },
    env,
    respond(value) {
      response = value;
      return value;
    },
  };
  await handler(ctx);
  return response;
}

// Runs seekly-open.compat.js like Surge / Loon / Stash / Shadowrocket do: a
// classic script with $request (plain-object headers), $argument and $done.
// `argument` overrides the $argument built from env (to test each app's shape).
function runCompat(url, { headers = NAVIGATE, method = 'GET', env, argument } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('$done was not called')), 1000);
    const sandbox = {
      $request: { url, method, headers: { ...headers } },
      $done(value) {
        clearTimeout(timer);
        if (!value || typeof value !== 'object') return reject(new Error(`$done(${value}) would drop the request`));
        resolve(value.response);
      },
      console,
    };
    if (argument !== undefined) sandbox.$argument = argument;
    else if (env) sandbox.$argument = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('&');
    vm.runInNewContext(COMPAT, sandbox, { filename: 'seekly-open.compat.js' });
  });
}

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

const landingScript = (body) => body.match(/<script>([\s\S]*?)<\/script>/)[1];

// Runs the landing page's inline script against a minimal stand-in for the
// browser: the two links, page visibility, events, one timer and location.
function runLandingScript(body, { navigator = {}, hidden = false, hash = '', referrer = '', framed = false } = {}) {
  const listeners = {};
  const on = (target) => (type, fn) => (listeners[`${target}:${type}`] ||= []).push(fn);
  const emit = (key, event = {}) => (listeners[key] || []).forEach((fn) => fn(event));
  const links = {};
  for (const id of ['app', 'web']) {
    const href = body.match(new RegExp(`id="${id}" href="([^"]*)"`))[1].replace(/&\w+;|&#39;/g, (e) => ENTITIES[e]);
    links[id] = Object.assign(new URL(href), { id, closest: () => links[id] });
  }
  let state = body.match(/<html[^>]* data-state="([a-z]+)"/)[1];
  let timer = null;
  const document = {
    hidden,
    referrer,
    getElementById: (id) => links[id],
    documentElement: { setAttribute: (name, value) => name === 'data-state' && (state = value) },
    addEventListener: on('document'),
  };
  const location = { href: '', origin: 'https://www.nodeseek.com', hash, replaced: null, replace(url) { this.replaced = url; } };
  vm.runInNewContext(landingScript(body), {
    URL,
    navigator,
    document,
    location,
    window: { top: framed ? {} : undefined, addEventListener: on('window') },
    setTimeout: (fn) => ((timer = fn), 1),
    clearTimeout: () => (timer = null),
  });
  emit('document:DOMContentLoaded');
  return {
    location,
    links,
    state: () => state,
    tick() {
      const fn = timer;
      timer = null;
      if (fn) fn();
    },
    hide() {
      document.hidden = true;
      emit('document:visibilitychange');
    },
    reveal() {
      document.hidden = false;
      emit('document:visibilitychange');
    },
    fire: (type) => emit(`window:${type}`),
    click(id, options) {
      let prevented = false;
      emit('document:click', { target: links[id], preventDefault: () => (prevented = true), ...options });
      return prevented;
    },
  };
}

for (const [label, run] of [['Egern', runEgern], ['compat', runCompat]]) {
  test(`${label}: redirects a browser navigation to seekly://post/<id> by default`, async () => {
    const response = await run('https://www.nodeseek.com/post-1038101-1');
    assert.equal(response.status, 302);
    assert.equal(response.headers.Location, 'seekly://post/1038101');
    assert.equal(response.headers['Cache-Control'], 'no-store');
  });

  test(`${label}: accepts the bare domain, a trailing slash, a query and a hash`, async () => {
    for (const url of [
      'https://nodeseek.com/post-42',
      'https://www.nodeseek.com/post-42-3/',
      'https://www.nodeseek.com/post-42-3?from=tg',
      'http://www.nodeseek.com/post-42#reply',
    ]) {
      assert.equal((await run(url))?.headers.Location, 'seekly://post/42', url);
    }
  });

  test(`${label}: leaves the Seekly app, API calls, iframes and prefetches alone`, async () => {
    const url = 'https://www.nodeseek.com/post-1-1';
    assert.equal(await run(url, { headers: { ...NAVIGATE, 'User-Agent': SEEKLY_UA } }), undefined);
    assert.equal(await run(url, { headers: { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors' } }), undefined);
    assert.equal(await run(url, { headers: { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate' } }), undefined);
    assert.equal(await run(url, { headers: { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Mode': 'no-cors' } }), undefined);
    assert.equal(await run(url, { headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' } }), undefined);
    assert.equal(await run(url, { method: 'POST' }), undefined);
  });

  test(`${label}: falls back to Accept: text/html without Fetch Metadata`, async () => {
    const url = 'https://www.nodeseek.com/post-7';
    assert.equal((await run(url, { headers: { 'User-Agent': SAFARI_UA, Accept: 'text/html,*/*' } }))?.status, 302);
    assert.equal(await run(url, { headers: { 'User-Agent': SAFARI_UA, Accept: 'application/json' } }), undefined);
  });

  test(`${label}: ?seekly=0 keeps the post in the browser`, async () => {
    for (const url of [
      'https://www.nodeseek.com/post-9-1?seekly=0',
      'https://www.nodeseek.com/post-9-1?a=1&seekly=0',
      'https://www.nodeseek.com/post-9-1?seekly=0#reply',
    ]) {
      assert.equal(await run(url), undefined, url);
    }
    assert.equal((await run('https://www.nodeseek.com/post-9-1?seekly=01'))?.status, 302);
  });

  test(`${label}: only an exact query parameter bypasses the redirect`, async () => {
    const url = 'https://nodeseek.com/post-9';
    for (const suffix of ['?x=?seekly=0', '#reply?seekly=0', '?a=1#reply&seekly=0', '?x=seekly=0', '?seekly=0?']) {
      assert.equal((await run(url + suffix))?.status, 302, suffix);
    }
    assert.equal(await run(url + '?seekly=1&seekly=0&x=1#reply'), undefined);
  });

  test(`${label}: keeps browser-only links intact, including empty queries and extra # characters`, async () => {
    const url = 'https://nodeseek.com/post-9-2';
    for (const [suffix, expected] of [
      ['?x=1&x=2#one#two', '?x=1&x=2&seekly=0#one#two'],
      ['?q=%23%3F+%26&', '?q=%23%3F+%26&seekly=0'],
      ['?#on', '?seekly=0#on'],
      ['?q=?', '?q=?&seekly=0'],
      ['#post-1', '?seekly=0#post-1'],
    ]) {
      const page = runLandingScript((await run(url + suffix, { env: { MODE: 'page' } })).body);
      page.click('web');
      assert.equal(page.location.replaced, url + expected);
      assert.equal(await run(page.location.replaced), undefined, 'no loop after choosing the web');
    }
  });

  test(`${label}: skips explicit API calls and non-HTML Accept values`, async () => {
    const url = 'https://www.nodeseek.com/post-10';
    const html = { 'User-Agent': SAFARI_UA, Accept: 'text/html' };
    const fetch = { ...html, 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors' };
    for (const headers of [
      { ...html, 'X-Requested-With': 'XMLHttpRequest' },
      { ...fetch, 'X-Requested-With': 'xmlhttprequest' },
      { ...fetch, 'Sec-Fetch-Site': 'cross-site' },
      { ...fetch, 'Sec-Fetch-Mode': 'no-cors' },
      { ...html, Accept: 'text/html-something' },
      { ...html, Accept: 'text/html; charset=utf-8; q=0.00, application/json' },
      { ...fetch, Accept: 'application/json, text/html;q=0' },
    ]) {
      assert.equal(await run(url, { headers }), undefined, JSON.stringify(headers));
    }
    const headers = { ...html, Accept: 'application/json, TEXT/HTML; q=0.8, */*' };
    assert.equal((await run(url, { headers }))?.status, 302);
  });

  test(`${label}: ignores non-post pages`, async () => {
    for (const url of ['https://www.nodeseek.com/', 'https://www.nodeseek.com/space/1', 'https://www.nodeseek.com/post-abc']) {
      assert.equal(await run(url), undefined, url);
    }
  });

  test(`${label}: MODE=page returns a landing page with both buttons and escaped links`, async () => {
    const response = await run('https://www.nodeseek.com/post-5-2?q="><script>#top', { env: { MODE: ' PAGE ' } });
    assert.equal(response.status, 200);
    assert.match(response.headers['Content-Type'], /^text\/html/);
    assert.match(response.body, /id="app" href="seekly:\/\/post\/5"/);
    assert.match(response.body, /id="web" href="https:\/\/www\.nodeseek\.com\/post-5-2\?q=&quot;&gt;&lt;script&gt;&amp;seekly=0#top"/);
    assert.doesNotMatch(response.body, /"><script>/);
    // The script runs before anything else on the page, and the post ID is
    // the only request data in it.
    assert.match(response.body, /^<!doctype html>\n<html[^>]*>\n<head>\n<meta charset="utf-8">\n<script>/);
    const script = landingScript(response.body);
    assert.match(script, /open\("seekly:\/\/post\/5"\);/);
    const plain = await run('https://nodeseek.com/post-5', { env: { MODE: 'page' } });
    assert.equal(script, landingScript(plain.body), 'host, page and raw query never enter the script');
    assert.doesNotMatch(script.replace('"seekly://post/5"', ''), /seekly:|script>/i);
  });

  test(`${label}: the landing page names the post, and the page only past page 1`, async () => {
    const post = (body) => body.match(/<p class="post">([^<]*)<\/p>/)[1];
    assert.equal(post((await run('https://www.nodeseek.com/post-5-3', { env: { MODE: 'page' } })).body), 'NodeSeek 帖子 #5 · 第 3 页');
    assert.equal(post((await run('https://www.nodeseek.com/post-5-1', { env: { MODE: 'page' } })).body), 'NodeSeek 帖子 #5');
    assert.equal(post((await run('https://www.nodeseek.com/post-5', { env: { MODE: 'page' } })).body), 'NodeSeek 帖子 #5');
  });

  test(`${label}: the landing page opens Seekly, then tells opened from blocked`, async () => {
    const { body } = await run('https://www.nodeseek.com/post-5-2?from=tg', { env: { MODE: 'page' } });
    const page = runLandingScript(body);
    assert.equal(page.location.href, 'seekly://post/5');
    assert.equal(page.state(), 'opening');

    // Still on screen when the timer fires: blocked, or Seekly is missing.
    page.tick();
    assert.equal(page.state(), 'failed');
    assert.match(body, /<span class="failed">[^<]*<br><a href="https:\/\/github\.com\/maow318\/seekly-open\/releases" rel="noreferrer">下载 Seekly<\/a>/);

    // Tapping the button tries again; Seekly coming up hides the page.
    page.click('app');
    assert.equal(page.state(), 'opening');
    page.hide();
    assert.equal(page.state(), 'opened');
    page.tick();
    assert.equal(page.state(), 'opened', 'the timer must not undo opened');

    // "Continue in browser" swaps the page for the post, so Back skips it.
    assert.equal(page.click('web'), true, 'default navigation prevented');
    assert.equal(page.location.replaced, 'https://www.nodeseek.com/post-5-2?from=tg&seekly=0');
  });

  test(`${label}: a background tab waits until first shown, and leaving after timeout is not success`, async () => {
    const { body } = await run('https://www.nodeseek.com/post-5', { env: { MODE: 'page' } });
    const page = runLandingScript(body, { hidden: true });
    assert.equal(page.location.href, '');
    page.reveal();
    assert.equal(page.location.href, 'seekly://post/5');
    page.tick();
    page.hide();
    page.reveal();
    page.fire('pagehide');
    assert.equal(page.state(), 'failed');
    page.click('app');
    page.hide();
    page.reveal();
    assert.equal(page.state(), 'opened', 'no repeated automatic launches');
  });

  test(`${label}: continue preserves browser fragments, modifiers and navigation history`, async () => {
    const url = 'https://www.nodeseek.com/post-5?p=1';
    const { body } = await run(url, { env: { MODE: 'page' } });
    const hash = '#reply-9#%E6%A5%BC';
    const page = runLandingScript(body, { hash });
    assert.equal(page.links.web.href, url + '&seekly=0' + hash);
    for (const options of [{ metaKey: true }, { ctrlKey: true }, { button: 1 }, { defaultPrevented: true }]) {
      assert.equal(page.click('web', options), false);
      assert.equal(page.location.replaced, null);
    }
    assert.equal(page.click('web'), true);
    assert.equal(page.location.replaced, url + '&seekly=0' + hash);
    page.fire('pagehide');
    assert.notEqual(page.state(), 'opened');
  });

  test(`${label}: only redirect fallback removes the matching NodeSeek worker`, async () => {
    const url = 'https://www.nodeseek.com/post-5';
    let removed = 0;
    const unregister = async () => { removed++; };
    const registration = { active: { scriptURL: 'https://www.nodeseek.com/sw.js?v=3' }, unregister };
    const browser = (getRegistration) => ({ navigator: { serviceWorker: { getRegistration } } });
    const { body } = await run(url, { headers: RELAYED });
    const page = runLandingScript(body, browser(async () => registration));
    assert.equal(page.location.href, 'seekly://post/5', 'the jump must not wait');
    await new Promise(setImmediate);
    assert.equal(removed, 1);

    for (const headers of [NAVIGATE, RELAYED]) {
      const manual = await run(url, { headers, env: { MODE: 'page' } });
      runLandingScript(manual.body, browser(async () => registration));
    }
    const fail = () => { throw new Error('blocked'); };
    for (const getRegistration of [
      async () => undefined,
      async () => ({ active: null, unregister }),
      async () => ({ active: { scriptURL: 'https://www.nodeseek.com/other.js' }, unregister }),
      async () => ({ active: { scriptURL: 'https://other.example/sw.js' }, unregister }),
      fail, async () => fail(), async () => ({ ...registration, unregister: async () => fail() }),
    ]) {
      assert.equal(runLandingScript(body, browser(getRegistration)).location.href, 'seekly://post/5');
    }
    await new Promise(setImmediate);
    assert.equal(removed, 1);
  });

  test(`${label}: pagehide also counts as Seekly taking over`, async () => {
    const page = runLandingScript((await run('https://www.nodeseek.com/post-5', { env: { MODE: 'page' } })).body);
    page.fire('pagehide');
    page.tick();
    assert.equal(page.state(), 'opened');
  });

  test(`${label}: an unknown MODE falls back to the redirect`, async () => {
    assert.equal((await run('https://www.nodeseek.com/post-3', { env: { MODE: 'nope' } }))?.status, 302);
  });

  test(`${label}: reads plain-object headers case-insensitively`, async () => {
    const headers = { 'user-agent': SAFARI_UA, 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' };
    assert.equal((await run('https://www.nodeseek.com/post-11', { headers, plainHeaders: true }))?.status, 302);
  });

  test(`${label}: a page load relayed by the service worker gets the landing page, even in redirect mode`, async () => {
    const url = 'https://www.nodeseek.com/post-1041825-2';
    for (const headers of [
      // fetch(event.request): destination stays document, mode is no longer navigate
      { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'same-origin', 'Sec-Fetch-Site': 'same-origin' },
      { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'cors' },
      // new Request(url, { headers }) keeps the HTML Accept header
      { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      // WebKit fetch(event.request) keeps navigate, but drops the destination.
      { ...NAVIGATE, 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'same-origin', Referer: 'https://www.nodeseek.com/sw.js?v=3', Accept: 'text/html,*/*' },
    ]) {
      const response = await run(url, { headers });
      assert.equal(response?.status, 200, JSON.stringify(headers));
      assert.equal(runLandingScript(response.body).location.href, 'seekly://post/1041825');
    }
  });

  test(`${label}: a worker losing the original Referer still lets in-site clicks stay on the web`, async () => {
    const url = 'https://www.nodeseek.com/post-92-2?from=tg';
    const headers = { ...RELAYED, Referer: 'https://www.nodeseek.com/sw.js', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', Accept: 'text/html' };
    const { body } = await run(url, { headers });
    let reads = 0;
    const navigator = { serviceWorker: { getRegistration: async () => { reads++; } } };
    for (const origin of [
      { referrer: 'https://www.nodeseek.com/' },
      { referrer: 'https://nodeseek.com/post-92-1?seekly=0' },
      { framed: true },
    ]) {
      const page = runLandingScript(body, { ...origin, navigator, hash: '#reply-27' });
      assert.equal(page.location.href, '');
      assert.equal(page.location.replaced, url + '&seekly=0#reply-27');
    }
    assert.equal(reads, 0, 'do not touch the worker when continuing in the browser');
    const outside = runLandingScript(body, { referrer: 'https://nodeseek.com.example.org/' });
    assert.equal(outside.location.href, 'seekly://post/92');
    assert.equal(outside.location.replaced, null);
  });

  test(`${label}: navigate with empty destination requires HTML and the NodeSeek worker`, async () => {
    const url = 'https://nodeseek.com/post-9';
    const empty = { ...NAVIGATE, 'Sec-Fetch-Dest': 'empty', Accept: 'text/html' };
    for (const headers of [
      empty,
      { ...empty, Referer: 'https://nodeseek.com/' },
      { ...empty, Referer: 'https://other.example/sw.js' },
      { ...empty, Referer: 'https://nodeseek.com/sw.js', Accept: '*/*' },
      { ...empty, Referer: 'https://nodeseek.com/sw.js', 'Sec-Fetch-Dest': 'iframe' },
    ]) {
      assert.equal(await run(url, { headers }), undefined);
    }
  });

  test(`${label}: links followed on NodeSeek itself stay in the browser`, async () => {
    const url = 'https://www.nodeseek.com/post-9-2';
    const WORKER = { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'same-origin', 'Sec-Fetch-Site': 'same-origin' };
    for (const headers of [
      // a plain click on the site: next page, another post, the home page
      { ...NAVIGATE, 'Sec-Fetch-Site': 'same-origin', Referer: 'https://www.nodeseek.com/post-9-1?seekly=0' },
      { ...NAVIGATE, 'Sec-Fetch-Site': 'same-origin' },
      { ...NAVIGATE, 'Sec-Fetch-Site': 'same-site', Referer: 'https://nodeseek.com/' },
      // no Fetch Metadata: only the Referer tells
      { 'User-Agent': SAFARI_UA, Accept: 'text/html', Referer: 'https://www.nodeseek.com/' },
      { ...NAVIGATE, Referer: 'https://nodeseek.com' },
      { 'User-Agent': SAFARI_UA, Accept: 'text/html', Referer: 'https://www.nodeseek.com/post-9-1' },
      // relayed by the service worker, which keeps the page's Referer
      { ...WORKER, Referer: 'https://www.nodeseek.com/post-9-1?seekly=0' },
      { ...WORKER, Referer: 'https://www.nodeseek.com/categories/tech' },
      { ...WORKER, Referer: 'https://nodeseek.com:443/space/1#/general' },
    ]) {
      assert.equal(await run(url, { headers }), undefined, JSON.stringify(headers));
    }
  });

  test(`${label}: links from outside NodeSeek still open Seekly`, async () => {
    const url = 'https://www.nodeseek.com/post-9-2';
    for (const headers of [
      { ...NAVIGATE, 'Sec-Fetch-Site': 'none' },
      { ...NAVIGATE, 'Sec-Fetch-Site': 'cross-site', Referer: 'https://www.google.com/' },
      { ...NAVIGATE, 'Sec-Fetch-Site': 'cross-site', Referer: 'https://evil.example/?u=https://www.nodeseek.com/post-1' },
      { ...NAVIGATE, 'Sec-Fetch-Site': 'cross-site', Referer: 'https://www.nodeseek.com.evil.example/post-1' },
      { 'User-Agent': SAFARI_UA, Accept: 'text/html', Referer: 'https://t.me/' },
    ]) {
      assert.equal((await run(url, { headers }))?.status, 302, JSON.stringify(headers));
    }
    // A relayed request is always same-origin. Its Referer is empty, the
    // worker's script, or the bare origin when the worker made the request.
    const WORKER = { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'same-origin', 'Sec-Fetch-Site': 'same-origin' };
    for (const referer of [undefined, 'https://www.nodeseek.com/sw.js', 'https://www.nodeseek.com/sw.js?v=3', 'https://www.nodeseek.com/', 'https://www.nodeseek.com']) {
      const headers = referer ? { ...WORKER, Referer: referer } : WORKER;
      assert.equal((await run(url, { headers }))?.status, 200, String(referer));
    }
  });

  test(`${label}: script fetches and prefetches of a post are not redirected`, async () => {
    const url = 'https://www.nodeseek.com/post-1041825-2';
    assert.equal(await run(url, { headers: { 'User-Agent': SAFARI_UA, 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Mode': 'cors', Accept: '*/*' } }), undefined);
    for (const purpose of [
      { 'Sec-Purpose': 'prefetch' },
      { 'Sec-Purpose': 'prefetch;prerender' },
      { Purpose: 'prefetch' },
      { 'X-Purpose': 'preview' },
      { 'X-Moz': 'prefetch' },
    ]) {
      assert.equal(await run(url, { headers: { ...NAVIGATE, ...purpose } }), undefined, JSON.stringify(purpose));
    }
    assert.equal(await run(url, { headers: { ...NAVIGATE, 'User-Agent': SEEKLY_UA, 'Sec-Fetch-Mode': 'same-origin' } }), undefined);
  });
}

test('Egern: reads only relevant headers and skips Accept on a clear navigation', async () => {
  const url = 'https://nodeseek.com/post-11';
  let reads = 0;
  const headers = {
    get Cookie() { reads++; },
    get Accept() { reads++; },
    ...NAVIGATE,
  };
  assert.equal((await runEgern(url, { headers, plainHeaders: true }))?.status, 302);
  assert.equal(reads, 0);
  for (const unreadable of [
    { get() { throw new Error('unavailable'); } },
    new Proxy({}, { ownKeys() { throw new Error('unavailable'); } }),
  ]) {
    assert.equal(await runEgern(url, { headers: unreadable, plainHeaders: true }), undefined);
  }
});

test('compat: parses module arguments only for requests it will handle', async () => {
  let reads = 0;
  const argument = { get MODE() { reads++; return 'page'; } };
  const url = 'https://nodeseek.com/post-11';
  assert.equal(await runCompat(url, { argument, headers: { ...NAVIGATE, 'User-Agent': SEEKLY_UA } }), undefined);
  assert.equal(await runCompat(url + '?seekly=0', { argument }), undefined);
  assert.equal(reads, 0);
  assert.equal((await runCompat(url, { argument }))?.status, 200);
  assert.equal(reads, 1);
});

test('compat: reads MODE from every $argument shape', async () => {
  const url = 'https://www.nodeseek.com/post-5';
  for (const argument of ['MODE=page', 'MODE=page&x=1', ' MODE = page ', 'page', { MODE: 'page' }, ['page'], '{"MODE":"page"}']) {
    assert.equal((await runCompat(url, { argument }))?.status, 200, JSON.stringify(argument));
  }
  for (const argument of ['MODE={{{MODE}}}', 'MODE={MODE}', '', 'MODE=redirect', { MODE: 'redirect' }, [], 'MODE=%E0%A4%A']) {
    assert.equal((await runCompat(url, { argument }))?.status, 302, JSON.stringify(argument));
  }
  assert.equal((await runCompat(url))?.status, 302, 'no $argument');
});

test('compat: a request without a method is treated as GET', async () => {
  assert.equal((await runCompat('https://www.nodeseek.com/post-5', { method: null }))?.status, 302);
});

test('preview: can switch states without launching the app or navigating', () => {
  const path = fileURLToPath(new URL('../scripts/preview.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [path], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const page = runLandingScript(result.stdout);
  assert.equal(page.state(), 'opening');
  for (const state of ['failed', 'opened', 'opening', 'unknown']) {
    page.location.hash = '#' + state;
    page.fire('hashchange');
    assert.equal(page.state(), state === 'unknown' ? 'opening' : state);
    assert.equal(page.location.href, '');
    assert.equal(page.location.replaced, null);
  }
});

test('build: runs from a checkout whose path has spaces or non-ASCII characters', () => {
  const dir = mkdtempSync(join(tmpdir(), '代码 seekly-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(fileURLToPath(new URL('../scripts/build-compat.mjs', import.meta.url)), join(dir, 'scripts/build-compat.mjs'));
    copyFileSync(fileURLToPath(new URL('../seekly-open.js', import.meta.url)), join(dir, 'seekly-open.js'));
    writeFileSync(join(dir, 'seekly-open.compat.js'), 'stale');
    const run = (...args) => spawnSync(process.execPath, [join(dir, 'scripts/build-compat.mjs'), ...args], { encoding: 'utf8' });

    assert.equal(run('--check').status, 1, 'a stale compat script must fail --check');
    assert.equal(run().status, 0);
    assert.equal(readFileSync(join(dir, 'seekly-open.compat.js'), 'utf8'), COMPAT);
    assert.equal(run('--check').status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compat: seekly-open.compat.js is up to date', async () => {
  const { buildCompat } = await import('../scripts/build-compat.mjs');
  assert.equal(COMPAT, buildCompat(readFileSync(new URL('../seekly-open.js', import.meta.url), 'utf8')));
});
