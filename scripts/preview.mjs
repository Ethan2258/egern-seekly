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
// Keep the preview independent of navigation and service worker handling.
// Changing the fragment should work without a reload.
const preview = `<script>
function preview() {
  var state = location.hash.slice(1);
  document.documentElement.setAttribute('data-state', state === 'opened' || state === 'failed' ? state : 'opening');
}
window.addEventListener('hashchange', preview);
preview();
</script>`;
const html = response.body.replace(/<script>[\s\S]*?<\/script>/, preview);
if (html === response.body) throw new Error('Missing landing page script');
process.stdout.write(html);
