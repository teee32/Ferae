import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('the HTTP server returns JSON for missing UI routes even with a legacy Web build present', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ferae-legacy-web-'));
  const previous = process.env.STATIC_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.STATIC_DIR;
    else process.env.STATIC_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, 'index.html'), '<html>legacy build</html>');
  process.env.STATIC_DIR = directory;

  const { createApp } = await import('../../server/app.js');
  const app = await createApp({ logger: false });
  t.after(() => app.close());
  for (const url of ['/', '/index.html', '/admin', '/assets/missing.js', '/reader/42', '/api/docs', '/api/docs/', '/api/v1/missing']) {
    const response = await app.inject({ url, headers: { accept: 'text/html' } });
    assert.equal(response.statusCode, 404, url);
    assert.match(String(response.headers['content-type']), /^application\/json\b/, url);
    assert.equal(response.json().error.code, 'NOT_FOUND', url);
  }
  const head = await app.inject({ method: 'HEAD', url: '/index.html', headers: { accept: 'text/html' } });
  assert.equal(head.statusCode, 404);
  assert.match(String(head.headers['content-type']), /^application\/json\b/);
  assert.equal((await app.inject({ url: '/api/v1/openapi.json' })).statusCode, 401);
  const session = await app.inject({ url: '/api/v1/auth/me' });
  assert.equal(session.statusCode, 200);
  assert.equal(session.json().user, null);
});
