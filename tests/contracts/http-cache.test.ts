import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { registerPrivateCachePolicy, privateStreamHeaders } from '../../server/http-cache.js';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

function assertPrivate(headers: Record<string, unknown>, browser = 'private, no-store'): void {
  assert.equal(headers['cache-control'], browser);
  assert.equal(headers['cdn-cache-control'], 'no-store');
  assert.equal(headers['cloudflare-cdn-cache-control'], 'no-store');
}

test('cache policy protects API errors and overrides accidental public cache headers', async () => {
  const app = Fastify({ bodyLimit: 8 });
  registerPrivateCachePolicy(app);
  app.addHook('onRequest', async (request, reply) => {
    if (request.url === '/api/denied') return reply.code(403).send({ error: 'denied' });
  });
  app.get('/api/public-mistake', async (_request, reply) => reply.header('Cache-Control', 'public, max-age=3600').send({ private: true }));
  app.post('/api/body', async () => ({ accepted: true }));
  app.get('/api/status/:code', async (request, reply) => reply.code(Number((request.params as { code: string }).code)).send({ error: 'test' }));
  app.get('/assets/public.js', async (_request, reply) => reply.header('Cache-Control', 'public, max-age=3600').send('public'));
  try {
    for (const url of ['/api', '/api/unknown', '/api/denied', '/api/public-mistake', ...[401, 403, 404, 413, 429, 500].map(code => `/api/status/${code}`)]) {
      assertPrivate((await app.inject({ url })).headers);
    }
    const tooLarge = await app.inject({ method: 'POST', url: '/api/body', payload: { text: 'more than eight bytes' } });
    assert.equal(tooLarge.statusCode, 413);
    assertPrivate(tooLarge.headers);
    const asset = await app.inject({ url: '/assets/public.js' });
    assert.equal(asset.headers['cache-control'], 'public, max-age=3600');
    assert.equal(asset.headers['cdn-cache-control'], undefined);
  } finally { await app.close(); }
});

test('file caching permits private revalidation only for successful reads', async () => {
  const app = Fastify();
  registerPrivateCachePolicy(app);
  app.get('/api/v1/documents/:id/file', async (request, reply) => {
    const code = Number((request.query as { code?: string }).code ?? 200);
    return reply.code(code).header('ETag', '"immutable"').header('Accept-Ranges', 'bytes').send(code === 304 ? undefined : 'data');
  });
  try {
    for (const code of [200, 206, 304, 401, 403, 404, 416, 500]) {
      for (const method of ['GET', 'HEAD'] as const) {
        const response = await app.inject({ method, url: `/api/v1/documents/file-id/file?code=${code}` });
        assert.equal(response.statusCode, code);
        assertPrivate(response.headers, [200, 206, 304].includes(code) ? 'private, no-cache, no-transform' : 'private, no-store');
        assert.equal(response.headers.etag, '"immutable"');
      }
    }
  } finally { await app.close(); }
});

test('hijacked event streams send explicit private CDN headers over HTTP', async () => {
  const app = Fastify();
  registerPrivateCachePolicy(app);
  app.get('/api/stream', (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { ...privateStreamHeaders, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    reply.raw.end('event: complete\ndata: {}\n\n');
  });
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const response = await fetch(`${address}/api/stream`);
    assertPrivate(Object.fromEntries(response.headers), 'private, no-store, no-transform');
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    assert.match(await response.text(), /event: complete/);
  } finally { await app.close(); }
});

test('real application reauthorizes conditional private file requests before returning 304', { skip: process.env.FERAE_INTEGRATION_TESTS !== '1' }, async () => {
  requireDisposableDatabase();
  const [{ createApp }, { db, migrate, closeDb }, { config }, { hashToken }] = await Promise.all([
    import('../../server/app.js'), import('../../server/db.js'), import('../../server/config.js'), import('../../server/auth.js'),
  ]);
  await migrate();
  const app = await createApp({ logger: false });
  const workspace = randomUUID();
  const userIds = [randomUUID(), randomUUID()];
  const tokens = userIds.map(() => randomBytes(32).toString('base64url'));
  let documentId = '';
  const headers = (user = 0) => ({ cookie: `ferae_session=${tokens[user]}`, origin: config.publicOrigin });
  try {
    await db.query('INSERT INTO workspaces(id,name) VALUES($1,$2)', [workspace, 'Cache tests']);
    for (const [index, id] of userIds.entries()) {
      await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [id, workspace, `Cache user ${index}`, 'member']);
      await db.query("INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), hashToken(tokens[index]!), id]);
    }
    const boundary = `cache-${randomUUID()}`;
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="private.md"\r\nContent-Type: text/markdown\r\n\r\n# Private source\n\r\n--${boundary}--\r\n`;
    const upload = await app.inject({ method: 'POST', url: '/api/v1/documents', headers: { ...headers(), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: body });
    assert.equal(upload.statusCode, 201, upload.body);
    documentId = upload.json().id;
    const url = `/api/v1/documents/${documentId}/file`;
    const first = await app.inject({ url, headers: headers() });
    assert.equal(first.statusCode, 200);
    assertPrivate(first.headers, 'private, no-cache, no-transform');
    const etag = String(first.headers.etag);
    const head = await app.inject({ method: 'HEAD', url, headers: headers() });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers.etag, etag);
    assert.equal(Number(head.headers['content-length']), first.rawPayload.length);
    assert.equal(head.rawPayload.length, 0);
    const headRange = await app.inject({ method: 'HEAD', url, headers: { ...headers(), range: 'bytes=0-4' } });
    assert.equal(headRange.statusCode, 206);
    assert.equal(Number(headRange.headers['content-length']), 5);
    assert.equal(headRange.rawPayload.length, 0);
    const unchanged = await app.inject({ url, headers: { ...headers(), 'if-none-match': etag } });
    assert.equal(unchanged.statusCode, 304);
    assertPrivate(unchanged.headers, 'private, no-cache, no-transform');
    for (const actorHeaders of [headers(1), {}]) {
      const denied = await app.inject({ url, headers: { ...actorHeaders, 'if-none-match': etag } });
      assert.ok([401, 404].includes(denied.statusCode));
      assertPrivate(denied.headers);
    }
    const range = await app.inject({ url, headers: { ...headers(), range: 'bytes=0-4', 'if-range': etag } });
    assert.equal(range.statusCode, 206);
    assert.equal(range.body, '# Pri');
    assertPrivate(range.headers, 'private, no-cache, no-transform');
    const invalid = await app.inject({ url, headers: { ...headers(), range: 'bytes=999999-' } });
    assert.equal(invalid.statusCode, 416);
    assertPrivate(invalid.headers);
    assertPrivate((await app.inject({ url: '/api/v1/auth/me', headers: headers() })).headers);
    await db.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1', [userIds[0]]);
    const revoked = await app.inject({ url, headers: { ...headers(), 'if-none-match': etag } });
    assert.equal(revoked.statusCode, 401);
    assertPrivate(revoked.headers);
  } finally {
    if (documentId) {
      // Use the normal delete route before removing fixtures to also remove its file.
      await db.query('UPDATE sessions SET revoked_at=NULL WHERE user_id=$1', [userIds[0]]);
      await app.inject({ method: 'DELETE', url: `/api/v1/documents/${documentId}`, headers: headers() });
    }
    await db.query('DELETE FROM documents WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM users WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM workspaces WHERE id=$1', [workspace]);
    await app.close();
    await closeDb();
  }
});
