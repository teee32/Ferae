import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { client, sha } from '../../scripts/work-client.mjs';

test('work CLI verifies streamed bytes before exposing a file and never replaces edits', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'work-client-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'curve');
  const id = randomUUID(),
    expected = Buffer.from('012345');
  let payload = Buffer.from('01234X');
  const server = createServer((req, res) => {
    const prefix = '/api/v1/artifact-versions/' + id;
    if (req.url === prefix) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ id, byte_size: expected.length, sha256: sha(expected) }));
    }
    if (req.url === prefix + '/content') {
      res.write(payload.subarray(0, 3));
      return res.end(payload.subarray(3));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const api = client('http://127.0.0.1:' + server.address().port, randomUUID());
  await assert.rejects(api.download(id, path), /download_hash_mismatch/);
  payload = expected.subarray(0, 4);
  await assert.rejects(api.download(id, path), /download_hash_mismatch/);
  assert.deepEqual(await readdir(root), []);
  payload = expected;
  await api.download(id, path);
  assert.deepEqual(await readFile(path), expected);
  await assert.rejects(api.download(id, path), { code: 'EEXIST' });
  assert.deepEqual(await readdir(root), ['curve']);
  assert.deepEqual(await readFile(path), expected);
});
