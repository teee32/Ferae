import assert from 'node:assert/strict';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';

test('knowledge history validates the exclusive version cursor and preserves the original route', async t => {
  const project_id = crypto.randomUUID(), entry = crypto.randomUUID();
  const client = connectReading({ project_id });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    return Response.json({ items: [], has_more: false });
  });
  for (const before of [0, -1, 1.5, NaN, Infinity, 2147483648]) {
    await assert.rejects(client.knowledge.history(entry, before), {
      status: 400, code: 'invalid_version',
    });
  }
  assert.deepEqual(requests, []);
  await client.knowledge.history(entry);
  await client.knowledge.history(entry, 13);
  const path = '/api/v1/projects/' + project_id + '/knowledge/' + entry;
  assert.deepEqual(requests, [path, path + '?before=13']);
});

test('research sends only the selected knowledge pins and leaves old requests unchanged', async t => {
  const project_id = crypto.randomUUID();
  const sdk = connectReading({ project_id });
  const input = { document_id: crypto.randomUUID(), revision_id: crypto.randomUUID(), question: 'Which study?' };
  const pin = { entry_id: crypto.randomUUID(), version: 2, content_hash: '3'.repeat(64) };
  const selected = { ...pin, title: 'Confirmed', content: 'Private', review_note: 'Do not forward' };
  const sent: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, '/api/v1/jobs');
    sent.push(JSON.parse(String(options.body)).payload);
    return Response.json({ id: crypto.randomUUID(), kind: 'research_task', project_id });
  });
  await sdk.research(input);
  await sdk.research({ ...input, knowledge: [selected] });
  assert.deepEqual(sent, [{ question: input.question }, { question: input.question, knowledge: [pin] }]);
});

test('a reader can page through detailed knowledge revisions until project access is revoked', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, db, workspace, owner, member } = await fixture(t);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const created = await app.inject({
    method: 'POST', url: '/api/v1/projects', headers: owner,
    payload: { title: 'Revision history', visibility: 'private' },
  });
  assert.equal(created.statusCode, 201, created.body);
  const project_id: string = created.json().id;
  const reader = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0].id;
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'viewer')", [project_id, reader]);
  const editor = connectReading({ api, project_id, headers: owner });
  const client = connectReading({ api, project_id, headers: member });
  const version = await editor.save({ kind: 'csv' }, 'load,deflection\n5,0.071\n');
  function revision(n: number, entry_id?: string) {
    return editor.knowledge.propose({
      title: 'Displacement', content: 'Revision ' + n,
      sources: [{ kind: 'version', version_id: version.id }],
      ...(entry_id && { entry_id, expected_version: n - 1 }),
    });
  }
  const { entry_id } = await revision(1);
  for (let n = 2; n <= 21; n++) await revision(n, entry_id);

  const first = await client.knowledge.history(entry_id);
  assert.ok(first.has_more);
  assert.deepEqual(first.items.map(item => item.version), Array.from({ length: 20 }, (_, i) => 21 - i));
  const before = first.items.at(-1)!.version;
  // A new head between page reads must not shift the exclusive cursor.
  await revision(22, entry_id);
  const last = await client.knowledge.history(entry_id, before);
  assert.equal(last.has_more, false);
  assert.deepEqual(last.items.map(item => item.version), [1]);
  const oldest = last.items[0]!;
  assert.equal(oldest.content, 'Revision 1');
  assert.equal(oldest.head_version, 22);
  const source = oldest.sources[0]!;
  assert.equal(source.kind, 'version');
  assert.equal(source.version_id, version.id);
  assert.equal(source.sha256, version.sha256);
  assert.deepEqual((await client.knowledge.history(entry_id, 1)).items, []);
  await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project_id, reader]);
  await assert.rejects(client.knowledge.history(entry_id, before), { status: 404 });
});
