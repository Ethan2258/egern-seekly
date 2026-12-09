// Writes the landing page for a post URL to stdout, to look at it in a
// browser after changing it. Add #opened or #failed to the file's address to
// see that state instead of "opening".
//
//   node scripts/preview.mjs [post URL] > landing.html
import handler from '../seekly-open.js';

const url = process.argv[2] || 'https://www.nodeseek.com/post-1038101-2';
let response;
await handler({
  request: {
    url,
    method: 'GET',
    headers: new Headers({ 'User-Agent': 'Mozilla/5.0 (preview)', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' }),
  },
  env: { MODE: 'page' },
  respond: (value) => (response = value),
});
if (!response) {
  console.error(`✖ ${url} is not a NodeSeek post URL`);
  process.exit(1);
}
// The preview has no Seekly to open: skip the jump and hold the state from the hash.
const JUMP = /open\("seekly:\/\/post\/\d+"\);/;
if (!JUMP.test(response.body)) {
  console.error('✖ the landing page script changed: update JUMP in scripts/preview.mjs');
  process.exit(1);
}
process.stdout.write(response.body.replace(JUMP, 'var hold = location.hash.slice(1);\n  if (hold) show(hold); else open();'));
