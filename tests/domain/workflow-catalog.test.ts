import assert from 'node:assert/strict';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';

test('personal catalogs page past 100 tied timestamps and keep immutable anchors across edits and deletion', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, db, workspace, owner, member } = await fixture(t);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const made = await app.inject({
    method: 'POST', url: '/api/v1/projects', headers: owner,
    payload: { title: 'Personal workflows', visibility: 'private' },
  });
  assert.equal(made.statusCode, 201, made.body);
  const project_id: string = made.json().id;
  const viewer = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0].id;
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'viewer')", [project_id, viewer]);
  const sdk = connectReading({ api, project_id, headers: owner });
  const peer = connectReading({ api, project_id, headers: member });
  // An import can create many items in a single transaction. Keep deliberate
  // ties even at microsecond precision and use different IDs in each catalog.
  const id = (prefix: number, n: number) => prefix + '0000000-0000-4000-9000-' + String(n).padStart(12, '0');
  const visual = {
    concurrency: 1,
    nodes: [{ id: 'n1', x: 0, y: 0, op: { kind: 'input' as const } }],
    edges: [],
  };
  await db.query(`INSERT INTO workflow_memories (id,version,project_id,user_id,title,method,state,created_at)
    SELECT ('10000000-0000-4000-9000-' || lpad(i::text,12,'0'))::uuid,1,$1,owner_id,
      'Method ' || i,'Check text','proposed','2020-01-01 00:00:00.123456+00'
    FROM projects, generate_series(1,103) i WHERE id=$1`, [project_id]);
  await db.query(`INSERT INTO workflow_template_versions (id,version,project_id,user_id,name,steps,visual,created_at)
    SELECT ('20000000-0000-4000-9000-' || lpad(i::text,12,'0'))::uuid,1,$1,owner_id,
      'Template ' || i,'[]',$2,'2020-01-01 00:00:00.123456+00'
    FROM projects, generate_series(1,103) i WHERE id=$1`, [project_id, visual]);

  const a = await sdk.memory.list(), b = await sdk.workflows.list();
  for (const [page, prefix] of [[a, 1], [b, 2]] as const) {
    assert.deepEqual(page.items.map(item => item.id), Array.from({ length: 100 }, (_, i) => id(prefix, 103 - i)));
    assert.ok(page.next);
  }
  assert.ok(a.next && b.next);
  assert.deepEqual((await sdk.memory.list({ before: a.next })).items.map(m => m.title), ['Method 3', 'Method 2', 'Method 1']);
  assert.deepEqual((await sdk.workflows.list({ before: b.next })).items.map(d => d.name), ['Template 3', 'Template 2', 'Template 1']);
  assert.deepEqual((await sdk.memory.list({ before: b.next })).items, []);
  assert.deepEqual((await peer.memory.list()).items, []);
  assert.deepEqual((await peer.workflows.list()).items, []);
  const personal = await peer.memory.propose({ title: 'Personal', method: 'Check independently' });
  assert.deepEqual((await peer.memory.list()).items.map(m => m.id), [personal.id]);
  assert.deepEqual((await peer.memory.list({ before: a.next })).items, []);

  await sdk.memory.change(id(1, 4), { action: 'delete', version: 1 });
  await sdk.memory.change(id(1, 3), { action: 'edit', version: 1, title: 'Updated', method: 'Read twice' });
  await sdk.memory.change(id(1, 2), { action: 'delete', version: 1 });
  await sdk.workflows.update(id(2, 4), { version: 1, visual, name: 'Newer anchor' });
  await sdk.workflows.update(id(2, 2), { version: 1, visual, name: 'Newer template' });
  const last = await sdk.memory.list({ before: a.next });
  assert.deepEqual(last.items.map(item => item.title), ['Method 1']);
  assert.equal(last.next, undefined);
  assert.equal((await sdk.memory.list({ limit: 1 })).items[0]?.title, 'Updated');
  const older = await sdk.workflows.list({ before: b.next, limit: 1 });
  assert.deepEqual(older.items.map(item => item.name), ['Template 3']);
  assert.ok(older.next);
  const end = await sdk.workflows.list({ before: older.next, limit: 1 });
  assert.deepEqual(end.items.map(item => item.name), ['Template 1']);
  assert.equal(end.next, undefined);
  for (const query of [{ limit: 0 }, { limit: 101 }, { before: 'bad' }, { before: id(1, 1) + '.2147483648' }]) {
    await assert.rejects(sdk.memory.list(query), { status: 400 });
    await assert.rejects(sdk.workflows.list(query), { status: 400 });
  }
  await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project_id, viewer]);
  await assert.rejects(peer.memory.list({ before: a.next }), { status: 404 });
  await assert.rejects(peer.workflows.list({ before: b.next }), { status: 404 });
});
