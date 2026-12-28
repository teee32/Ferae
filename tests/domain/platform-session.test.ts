import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import test, { type TestContext } from 'node:test';
import { connectReading, readingTransport } from '../../domain-sdk/reading.js';

// Real streaming fetch on loopback. No credentials or persisted files needed.
async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

test('a mutable Headers object cannot rebind a Reading client or change a request in flight', async t => {
  const observed: string[] = [];
  const api = await listen(t, (req, res) => {
    observed.push(String(req.headers['x-csrf-token']));
    res.end('{}');
  });
  const headers = new Headers({ 'X-CSRF-Token': 'first-client' });
  const old = readingTransport({ api, headers });
  headers.set('X-CSRF-Token', 'replacement-client');
  await old.get('/continued');
  await assert.rejects(old.request('/unsafe', { headers }), { code: 'session_binding_changed' });
  await readingTransport({ api, headers }).get('/new');
  assert.deepEqual(observed, ['first-client', 'replacement-client']);
});

for (const source of ['caller', 'lifetime']) {
  test('Reading ' + source + ' cancellation interrupts a live response stream', { timeout: 5000 }, async t => {
    const requests: string[] = [];
    const api = await listen(t, (req, res) => {
      requests.push(req.url!);
      if (req.url === '/ping') res.end('{"ok":true}');
      else res.write('A');
    });
    const lifetime = new AbortController();
    const caller = new AbortController();
    const client = readingTransport({ api, signal: lifetime.signal });
    const response = await client.request('/stream', { signal: caller.signal });
    const reader = response.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'A');
    const next = reader.read();
    (source === 'caller' ? caller : lifetime).abort();
    await assert.rejects(next, { name: 'AbortError' });
    reader.releaseLock();
    if (source === 'caller') {
      assert.deepEqual(await client.get('/ping'), { ok: true });
      lifetime.abort();
    }
    await assert.rejects(client.post('/write', {}), { name: 'AbortError' });
    assert.deepEqual(requests, source === 'caller' ? ['/stream', '/ping'] : ['/stream']);
    assert.deepEqual(await readingTransport({ api }).get('/ping'), { ok: true });
  });
}

test('closing a Reading client during upload prevents further chunks and completion', { timeout: 5000 }, async t => {
  const project_id = randomUUID();
  const id = randomUUID();
  const lifetime = new AbortController();
  const requests: string[] = [];
  const api = await listen(t, (req, res) => {
    requests.push(req.url!);
    req.resume();
    if (req.url === '/artifact-uploads') {
      res.end(JSON.stringify({ id, project_id, chunk_bytes: 1, received_chunks: [] }));
    } else {
      lifetime.abort();
      res.end('{}');
    }
  });
  const client = connectReading({ api, project_id, signal: lifetime.signal });
  await assert.rejects(client.save({ kind: 'csv' }, 'x,y'), { name: 'AbortError' });
  assert.deepEqual(requests, ['/artifact-uploads', '/artifact-uploads/' + id + '/chunks/0']);
});
