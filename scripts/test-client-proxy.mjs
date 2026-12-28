#!/usr/bin/env node
// CADDY=/path/to/caddy node scripts/test-client-proxy.mjs
// No Compose project, production data, certificates or public listeners needed.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const caddy = process.env.CADDY || 'caddy';
const dir = mkdtempSync(join(tmpdir(), 'ferae-proxy-'));
const env = { PATH: process.env.PATH, HOME: dir, PUBLIC_HOSTNAME: 'proxy.invalid' };
const client = join(dir, 'client');
const listen = async server => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return '127.0.0.1:' + server.address().port;
};
const bytes = Buffer.from([0, 255, 64, 10]);
const reservations = [];
let proxy, stream, uploadRequest;
const backend = createServer(async (request, response) => {
  const { headers, method, url } = request;
  if (url === '/api/v1/jobs/test/events') {
    stream = response;
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'private, no-store, no-transform' });
    return response.write('data: ' + headers['last-event-id'] + '\n\n'); // stay open until cancelled
  }
  if (url === '/api/v1/documents/test/file' && headers.range === 'bytes=4-7' && headers['if-range'] === '"rev"') {
    response.writeHead(206, { 'Cache-Control': 'private, no-cache, no-transform', 'Content-Range': 'bytes 4-7/8', ETag: '"rev"' });
    return response.end(bytes);
  }
  if (method === 'PUT') {
    uploadRequest = request;
    const body = [];
    for await (const chunk of request) body.push(chunk);
    response.setHeader('Set-Cookie', 'test=fixture; Path=/; HttpOnly; SameSite=Strict');
    return response.end(Buffer.concat(body));
  }
  response.writeHead(url === '/health' ? 200 : method === 'OPTIONS' ? 204 : 404, {
    'Content-Type': 'application/json', 'CDN-Cache-Control': 'public', 'Cloudflare-CDN-Cache-Control': 'public',
  });
  response.end(JSON.stringify({ method, url }));
});

const html = { headers: { Accept: 'text/html,application/xhtml+xml' } };
function noSharedCache(response) {
  for (const key of ['CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control']) assert.equal(response.headers.get(key), 'no-store');
}

async function checkClient(get) {
  const page = await get('/projects/test/reader?view=one', html);
  assert.equal(await page.text(), '<title>fixture</title>');
  assert.match(page.headers.get('content-security-policy'), /script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'/);
  const worker = await get('/sdk/hash-worker.js');
  assert.match(worker.headers.get('content-type'), /javascript/);
  assert.equal(worker.headers.get('content-security-policy'), "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'");
  assert.equal(await worker.text(), 'export {}');
  for (const path of ['/missing.js', '/.env']) assert.equal((await get(path, html)).status, 404);
  assert.equal((await get('/missing')).status, 404);
  assert([404, 405].includes((await get('/missing', { ...html, method: 'POST' })).status));
}

async function checkBackend(get, origin) {
  for (const url of ['/health', '/api', '/api/v1/missing?cursor=a%2Fb']) {
    const response = await get(url, html);
    assert.equal(response.status, url === '/health' ? 200 : 404);
    assert.deepEqual(await response.json(), { method: 'GET', url });
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    noSharedCache(response);
  }
  assert.equal((await get('/api/v1/auth/me', { method: 'OPTIONS', headers: { Origin: origin } })).status, 204);
  const headers = { Origin: origin, Cookie: 'test=fixture', 'X-CSRF-Token': 'fixture', 'Idempotency-Key': 'fixture',
    'Content-Type': 'application/octet-stream', 'X-Chunk-SHA256': 'test' };
  const upload = await get('/api/v1/uploads/test/chunks/0', { method: 'PUT', headers, body: bytes });
  assert.deepEqual(Buffer.from(await upload.arrayBuffer()), bytes);
  assert.equal(uploadRequest.headers.host, new URL(origin).host);
  for (const [key, value] of Object.entries(headers)) assert.equal(uploadRequest.headers[key.toLowerCase()], value);
  assert.equal(upload.headers.get('Set-Cookie'), 'test=fixture; Path=/; HttpOnly; SameSite=Strict');
  const file = await get('/api/v1/documents/test/file', { headers: { Range: 'bytes=4-7', 'If-Range': '"rev"' } });
  assert.equal(file.status, 206);
  assert.equal(file.headers.get('Content-Range'), 'bytes 4-7/8');
  assert.equal(file.headers.get('ETag'), '"rev"');
  assert.equal(file.headers.get('Cache-Control'), 'private, no-cache, no-transform');
  noSharedCache(file);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);

  const events = await get('/api/v1/jobs/test/events', { headers: { 'Last-Event-ID': '7' } });
  assert.equal(events.headers.get('Cache-Control'), 'private, no-store, no-transform');
  noSharedCache(events);
  const reader = events.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: 7\n\n');
  const disconnected = once(stream, 'close', { signal: AbortSignal.timeout(3000) });
  await reader.cancel();
  await disconnected;
}

try {
  mkdirSync(join(client, 'sdk'), { recursive: true });
  writeFileSync(join(client, 'index.html'), '<title>fixture</title>');
  writeFileSync(join(client, 'sdk/hash-worker.js'), 'export {}');
  writeFileSync(join(client, '.env'), 'fixture');
  const upstream = await listen(backend);
  const servers = {};
  for (const name of ['Caddyfile', 'Caddyfile.internal', 'Caddyfile.client']) {
    const config = ['--adapter', 'caddyfile', '--config', join(import.meta.dirname, '../deploy', name)];
    execFileSync(caddy, ['validate', ...config], { env, stdio: 'pipe' });
    // Exercise the adapted HTTP routes with one loopback listener per config.
    // Don't start the TLS issuers, use the system trust store or contact Compose.
    const routes = execFileSync(caddy, ['adapt', ...config], {
      env: { ...env, PUBLIC_HOSTNAME: '127.0.0.1', FERAE_CLIENT_ROOT: client, FERAE_UPSTREAM: upstream },
    });
    const adapted = JSON.parse(routes, (key, value) => {
      if (key !== 'dial') return value;
      assert.equal(value, name === 'Caddyfile.client' ? upstream : 'app:3000');
      return upstream;
    });
    assert.equal(adapted.admin.disabled, true);
    assert.match(routes.toString(), /"max_size":269484032\b/);
    const [http] = Object.values(adapted.apps.http.servers);
    const reservation = createServer();
    reservations.push(reservation);
    http.listen = [await listen(reservation)];
    http.automatic_https = { disable: true };
    servers[name] = http;
  }
  const testConfig = join(dir, 'test.json');
  writeFileSync(testConfig, JSON.stringify({ admin: { disabled: true }, apps: { http: { servers } } }));
  for (const reservation of reservations) reservation.close();
  proxy = spawn(caddy, ['run', '--config', testConfig], { env, stdio: 'ignore' });
  const probes = [];
  for (const [name, http] of Object.entries(servers)) {
    const origin = 'http://' + http.listen[0];
    const get = (path, options) => fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(5000), ...options });
    for (let attempt = 0; ; attempt++) {
      try { await (await get('/health')).text(); break; } catch (error) {
        if (attempt > 100 || proxy.exitCode !== null) throw error;
        await delay(30);
      }
    }
    if (name === 'Caddyfile.client') await checkClient(get);
    await checkBackend(get, origin);
    probes.push(get);
  }
  backend.close();
  backend.closeAllConnections();
  for (const get of probes) {
    const unavailable = await get('/api/v1/auth/me', html);
    assert.equal(unavailable.status, 502);
    assert.equal(unavailable.headers.get('Cache-Control'), 'private, no-store');
    noSharedCache(unavailable);
    assert.match(await unavailable.text(), /^502 /);
  }
  console.log('Three Caddyfiles validated. Loopback client, API, upload, range, SSE and error checks passed.');
} finally {
  for (const reservation of reservations) if (reservation.listening) reservation.close();
  backend.close();
  backend.closeAllConnections();
  if (proxy?.kill()) await once(proxy, 'exit');
  rmSync(dir, { recursive: true, force: true });
}
