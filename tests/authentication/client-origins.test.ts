import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { clientOrigins, registerClientOrigins, streamCorsHeaders } from '../../server/client-origins.js';

const api = new URL('https://api.example.org');
const client = 'https://reader.example.org';
const allowed = clientOrigins(api, 'example.org', client + ', ' + client, false);
test('browser origins are exact, same scheme and inside the existing WebAuthn RP', () => {
  assert.deepEqual(allowed, [api.origin, client]);
  assert.deepEqual(clientOrigins(api, 'example.org', '', false), [api.origin]);
  for (const invalid of ['*', 'null', 'http://reader.example.org', 'https://*.example.org',
    'https://otherexample.org', 'https://example.org.invalid', client + '/', client + '?x=1', 'https://me@reader.example.org']) {
    assert.throws(() => clientOrigins(api, 'example.org', invalid, false), /FERAE_CLIENT_ORIGINS/);
  }
  assert.throws(() => clientOrigins(api, 'example.org', client, true));
  assert.throws(() => clientOrigins(api, 'api.example.org', client, false));
});

test('credentialed preflights, cache variation and hijacked SSE use the same exact origin', async t => {
  const app = Fastify();
  t.after(() => app.close());
  await registerClientOrigins(app, allowed);
  const url = '/api/v1/test';
  app.get(url, (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { ...streamCorsHeaders(reply), 'Content-Type': 'text/event-stream' });
    reply.raw.end('event: end\ndata: {}\n\n');
  });
  const headers = { origin: client, 'access-control-request-method': 'PUT',
    'access-control-request-headers': 'X-CSRF-Token, If-Range, X-Chunk-SHA256' };
  const response = await app.inject({ method: 'OPTIONS', url, headers });
  assert.equal(response.statusCode, 204);
  assert.match(String(response.headers['access-control-allow-headers']), /x-chunk-sha256/i);
  for (const result of [response, await app.inject({ url, headers: { origin: client } })]) {
    assert.equal(result.headers['access-control-allow-origin'], client);
    assert.equal(result.headers['access-control-allow-credentials'], 'true');
    assert.match(String(result.headers.vary), /origin/i);
  }
  const exposed = String((await app.inject({ url, headers: { origin: client } }))
    .headers['access-control-expose-headers']).toLowerCase().split(/,\s*/u);
  for (const name of ['x-version-id', 'x-source-sha256', 'content-disposition', 'etag', 'content-range'])
    assert.ok(exposed.includes(name), name);
  assert(!exposed.includes('*'));
  const foreign = await app.inject({ url, headers: { origin: 'https://else.example.org' } });
  assert.equal(foreign.headers['access-control-expose-headers'], undefined);
  for (const path of ['/api/v1/external/mcp','/api/v1/external/call','/private']) {
    const blocked = await app.inject({ url: path, method: 'OPTIONS', headers });
    assert.equal(blocked.headers['access-control-allow-origin'], undefined);
  }
  for (const extra of [{ origin: 'https://else.example.org' }, { 'sec-fetch-site': 'cross-site' }]) {
    const blocked = await app.inject({ url, method: 'OPTIONS', headers: { ...headers, ...extra } });
    assert.equal(blocked.headers['access-control-allow-origin'], undefined);
  }
});
