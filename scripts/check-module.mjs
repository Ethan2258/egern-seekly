// Consistency checks for seekly.yaml and the Surge / Shadowrocket / Loon / Stash
// configs, without a YAML dependency: match pattern, script URL, MITM hosts,
// the QUIC rule and the default MODE must agree with the scripts and README.
import { readFileSync } from 'node:fs';
import handle from '../seekly-open.js';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const problems = [];

// Keep the indentation of the two YAML files and the #! module directives.
function config(file) {
  return readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    .split('\n').map((line) => line.trimEnd()).filter((line) => line && !/^\s*(?:#(?!!)|;|\/\/)/.test(line));
}

// Read one complete [Section] or indented YAML block. An extra hostname
// or a disabled line must not pass just because the expected text occurs.
function section(lines, key) {
  const start = lines.indexOf(key);
  if (start < 0 || start !== lines.lastIndexOf(key)) return '';
  const end = key.startsWith('[')
    ? (line) => line.startsWith('[')
    : (line) => line.search(/\S/) <= key.search(/\S/);
  let i = start + 1;
  while (i < lines.length && !end(lines[i])) i++;
  return lines.slice(start + 1, i).join('\n');
}

const repoRaw = 'https://raw.githubusercontent.com/Ethan2258/egern-seekly/main/';
const yaml = config('seekly.yaml');
const scripting = section(yaml, 'scriptings:');
if (!scripting.startsWith('  - http_request:\n') ||
    !scripting.includes(`\n      script_url: "${repoRaw}seekly-open.js"\n`) ||
    !scripting.endsWith('\n      env:\n        MODE: "{{{MODE}}}"')) {
  problems.push('seekly.yaml: http_request should load seekly-open.js from main and pass MODE via env');
}

let pattern = '';
let match;
try {
  // Our double-quoted patterns only use escapes shared by JSON and YAML.
  pattern = JSON.parse(scripting.match(/^      match: (".*")$/m)?.[1] || '""');
  if (!pattern) throw new Error('missing http_request match');
  match = new RegExp(pattern);
} catch (error) {
  problems.push(`seekly.yaml: match is not a valid regex (${error.message})`);
}

// Exercise the real default handler rather than parsing its JS source.
const samples = {
  'https://www.nodeseek.com/post-1038101-1': '1038101',
  'https://nodeseek.com/post-1038101': '1038101',
  'http://www.nodeseek.com/post-42-3?x=1#reply': '42',
  'https://nodeseek.com/post-42-3/': '42',
  'https://nodeseek.com/post-42/?from=tg': '42',
  'https://nodeseek.com/post-42#reply': '42',
  'https://www.nodeseek.com/': null,
  'https://www.nodeseek.com/space/1': null,
  'https://www.nodeseek.com/api/post-1': null,
  'https://www.nodeseek.com/post-1.js': null,
  'https://www.nodeseek.com/post-1-': null,
  'https://www.nodeseek.com/post-1-2-3': null,
  'https://www.nodeseek.com/post-1-2/edit': null,
  'https://cdn.nodeseek.com/post-1': null,
  'https://evil.example/post-1?https://www.nodeseek.com/post-1': null,
};
const headers = new Headers({ 'User-Agent': 'Safari', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' });
for (const [url, id] of Object.entries(samples)) {
  if (match && match.test(url) !== !!id) problems.push(`seekly.yaml match: ${url} should ${id ? '' : 'not '}match`);
  let response;
  await handle({ request: { method: 'GET', url, headers }, respond(value) { response = value; } });
  if (id ? response?.status !== 302 || response.headers?.Location !== `seekly://post/${id}` : response !== undefined) {
    problems.push(`seekly-open.js: expected ${id ? 'redirect to post ' + id : 'pass-through'} for ${url}`);
  }
}

const hosts = ['nodeseek.com', 'www.nodeseek.com'];
if (section(yaml, 'mitm:') !== '  hostnames:\n' + hosts.map((host) => `    - "${host}"`).join('\n')) {
  problems.push(`seekly.yaml: mitm hostnames should be exactly ${hosts.join(', ')}`);
}

// Without this rule browsers reach nodeseek.com over HTTP/3, which MITM cannot see.
if (!/^\s*- and:\s+match:\s+- domain_suffix:\s+match: "nodeseek\.com"\s+- protocol:\s+match: "quic"\s+policy: REJECT$/.test(section(yaml, 'rules:'))) {
  problems.push('seekly.yaml: rules should REJECT QUIC for nodeseek.com');
}

if (section(yaml, 'compat_arguments:') !== '  MODE: "redirect"' || !/`redirect`（默认）/.test(readme)) {
  problems.push('seekly.yaml and README.md should default to MODE=redirect');
}

// The other apps share the same pattern and use the compat script.
const compatUrl = `${repoRaw}seekly-open.compat.js`;
const apps = {
  'seekly.sgmodule': {
    script: `seekly-open = type=http-request,pattern=${pattern},script-path=${compatUrl},timeout=10,argument=MODE={{{MODE}}}`,
    mitm: 'hostname = %APPEND% nodeseek.com, www.nodeseek.com',
    quic: 'AND,((DOMAIN-SUFFIX,nodeseek.com),(PROTOCOL,QUIC)),REJECT-NO-DROP',
    extra: ['#!arguments=MODE:redirect'],
  },
  'seekly.module': {
    script: `seekly-open = type=http-request,pattern=${pattern},script-path=${compatUrl},timeout=10,argument=MODE=redirect`,
    mitm: 'hostname = %APPEND% nodeseek.com, www.nodeseek.com',
    quic: 'AND,((DOMAIN-SUFFIX,nodeseek.com),(PROTOCOL,UDP),(DEST-PORT,443)),REJECT-NO-DROP',
    extra: [],
  },
  'seekly.plugin': {
    script: `http-request ${pattern} script-path=${compatUrl}, timeout=10, tag=NodeSeek 帖子跳转 Seekly, argument=[{MODE}]`,
    mitm: 'hostname = nodeseek.com, www.nodeseek.com',
    quic: 'AND,((DOMAIN-SUFFIX,nodeseek.com),(PROTOCOL,QUIC)),REJECT-NO-DROP',
    extra: ['MODE = select,"redirect","page",'],
  },
  'seekly.stoverride': {
    script: `- match: "${pattern.replace(/\\/g, '\\\\')}"`,
    mitm: 'mitm:\n    - "nodeseek.com"\n    - "www.nodeseek.com"',
    quic: '- "AND,((DOMAIN-SUFFIX,nodeseek.com),(PROTOCOL,QUIC)),REJECT-NO-DROP"',
    extra: [`url: "${compatUrl}"`, 'argument: "MODE=redirect"', 'type: request', 'engine: jsc'],
  },
};
for (const [file, want] of Object.entries(apps)) {
  const lines = config(file);
  const stash = file === 'seekly.stoverride';
  const mitm = stash ? 'mitm:\n' + section(lines, '  mitm:') : section(lines, '[MITM]');
  const rule = stash ? section(lines, 'rules:').trim() : section(lines, '[Rule]');
  const script = stash ? section(lines, '  script:').trim().split('\n')[0] : section(lines, '[Script]');
  if (stash && (!section(lines, 'http:').includes('\n      name: "seekly-open"\n') ||
      !section(lines, 'script-providers:').startsWith(`  seekly-open:\n    url: "${compatUrl}"\n`))) {
    problems.push(`${file}: http.script must reference the seekly-open provider`);
  }
  if (mitm !== want.mitm) problems.push(`${file}: MITM should be exactly ${want.mitm}`);
  if (rule !== want.quic) problems.push(`${file}: QUIC rule should be ${want.quic}`);
  if (script !== want.script) problems.push(`${file}: script should be ${want.script}`);
  for (const line of want.extra) {
    const found = file === 'seekly.plugin'
      ? section(lines, '[Argument]').startsWith(line)
      : lines.some((v) => v.trim() === line);
    if (!found) problems.push(`${file}: missing ${line}`);
  }
}
for (const file of ['seekly.yaml', ...Object.keys(apps)]) {
  if (!readme.includes(`${repoRaw}${file}`)) problems.push(`README.md: missing install URL for ${file}`);
}

if (problems.length) {
  console.error(problems.map((p) => `✖ ${p}`).join('\n'));
  process.exit(1);
}
console.log(`模块检查通过（seekly.yaml + ${Object.keys(apps).length} 个其他应用）：${Object.keys(samples).length} 个链接样例，MITM ${hosts.join(', ')}`);
