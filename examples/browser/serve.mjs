#!/usr/bin/env node
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { trustedOrigin } from './public/http.js';

const api = trustedOrigin(process.env.FERAE_ORIGIN || 'http://localhost:3000');
const site = new URL(trustedOrigin(process.env.FERAE_EXAMPLE_ORIGIN || 'http://localhost:4334'));
const port = Number(process.env.PORT || site.port || 4334);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
if (site.protocol !== new URL(api).protocol) throw new Error('Use the same scheme for the page and the API');

// Resolve the installed npm package. Serve only the assets explicitly listed here.
const sdk = import.meta.resolve('@ferae/client/browser');
const assets = new Map([
  ['/config.json', { type: 'application/json', body: JSON.stringify({ api }) }],
]);
async function add(name, type, url) {
  assets.set(name, { type, body: await readFile(url) });
}
await add('/', 'text/html', new URL('./public/index.html', import.meta.url));
await add('/memory.html', 'text/html', new URL('./public/memory.html', import.meta.url));
for (const name of ['http.js', 'app.js', 'flows.js', 'memory.js']) {
  await add('/' + name, 'text/javascript', new URL('./public/' + name, import.meta.url));
}
await add('/app.css', 'text/css', new URL('./public/app.css', import.meta.url));
await add('/sample.md', 'text/plain', new URL('./public/sample.md', import.meta.url));
for (const name of ['browser.js', 'hash-worker.js', 'THIRD_PARTY_NOTICES.txt']) {
  await add('/sdk/' + name, name.endsWith('.js') ? 'text/javascript' : 'text/plain', new URL(name, sdk));
}

const app = createServer((req, res) => {
  if (req.headers.host !== site.host) return res.writeHead(421).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
  const asset = assets.get(req.url);
  if (!asset) return res.writeHead(404).end();
  res.writeHead(200, {
    'Content-Type': asset.type + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': [
      "default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
      "connect-src 'self' " + api, "script-src 'self' 'wasm-unsafe-eval'", "worker-src 'self'", "style-src 'self'",
    ].join('; '),
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : asset.body);
});
app.listen(port, '127.0.0.1', () => console.log('Ferae examples', site.origin, '→', api));
